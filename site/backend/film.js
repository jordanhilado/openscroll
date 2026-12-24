// SPDX-License-Identifier: MIT OR Apache-2.0
// Hosted build only: exports a slide with clips as an MP4 without ffmpeg.
//
// Where the desktop app sends layers to ffmpeg, this draws every frame of the
// slide with the one renderer, decoded clip frames in place of their stills,
// and hands the canvas to the browser's own H.264 encoder. Timing follows
// src/filtergraph.rs: 30 frames a second, the longest clip decides the length,
// shorter ones loop or hold their last frame.

import {
  ALL_FORMATS, AudioBufferSink, AudioBufferSource, BlobSource, BufferTarget, CanvasSink, CanvasSource,
  Input, Mp4OutputFormat, Output, Quality, canEncodeAudio,
} from './vendor/mediabunny.js';
import { originalOf } from './api.js';
import { lutKey } from './color.js';
import { slideArea, sourcesFor, visibleVideos } from './export.js';
import { glassMargin } from './glass.js';
import { applyLut, library, makeCanvas } from './media.js';
import { heightOf, nameOf, W } from './model.js';
import { drawSlide, mediaGeometry } from './render.js';
import { limit, stretch } from './sound.js';

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

function timingOf(el, fps) {
  const item = library.byPath.get(el.src);
  const v = el.video;
  const end = Math.min(v.end, item.duration);
  const length = Math.max((end - v.start) / v.speed, 1 / fps);
  return {
    el, item, start: v.start, end, speed: v.speed, loop: v.loop, volume: v.volume,
    sound: item.audio && !v.muted && v.volume > 0,
    // One pass, in output frames.
    count: Math.max(1, Math.round(length * fps)),
    length, shown: -1, canvas: null,
  };
}

/** Which frame of its pass a clip shows on output frame `n`. */
const frameAt = (clip, n) => (clip.loop ? n % clip.count : Math.min(n, clip.count - 1));

/** The source times a clip is asked for, one for each change of frame. */
function* sourceTimes(clip, total, fps, first) {
  let last = -1;
  for (let n = 0; n < total; n++) {
    const k = frameAt(clip, n);
    if (k === last) continue;
    last = k;
    yield Math.max(first, clip.start + (k / fps) * clip.speed);
  }
}

/**
 * Renders slide `i` of `project` as H.264 with AAC sound.
 * Resolves to { blob, note }, where `note` is something the user should know.
 */
export async function encodeSlide(project, i, { limits, signal, onProgress = () => {} }) {
  const fps = limits.video_fps;
  const H = heightOf(project);
  const clips = visibleVideos(project, slideArea(project, i)).map(({ el }) => timingOf(el, fps));
  const longest = Math.max(...clips.map((c) => c.length));
  const total = Math.max(1, Math.round(clamp(longest, limits.min_video_seconds, limits.max_video_seconds) * fps));

  const canvas = makeCanvas(W, H);
  const ctx = canvas.getContext('2d');
  const stills = await sourcesFor(project, i, glassMargin(project, i));
  const env = {
    ...stills,
    picture(el, width) {
      const frame = clips.find((c) => c.el.id === el.id)?.canvas;
      if (!frame) return stills.picture(el, width);
      return lutKey(el.adjust) ? applyLut(frame, frame.width, frame.height, el.adjust) : frame;
    },
  };

  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
  const inputs = [];
  try {
    for (const clip of clips) {
      const file = originalOf(clip.el.src);
      if (!file) throw new Error(`${nameOf(clip.el)} is missing from the library.`);
      clip.input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
      inputs.push(clip.input);
      const track = await clip.input.getPrimaryVideoTrack();
      if (!track || !(await track.canDecode())) throw new Error(`This browser can’t decode ${nameOf(clip.el)}.`);
      // No larger than it is drawn: the decoder scales faster than the canvas.
      const drawn = Math.ceil(clip.item.width * (mediaGeometry(clip.el, clip.item)?.place.scale ?? 1));
      const width = clamp(drawn, 2, await track.getDisplayWidth());
      const sink = new CanvasSink(track, { width, poolSize: 2 });
      clip.frames = sink.canvasesAtTimestamps(sourceTimes(clip, total, fps, await track.getFirstTimestamp()));
    }
    signal?.throwIfAborted();

    const video = new CanvasSource(canvas, {
      codec: 'avc',
      quality: new Quality({ bitrate: Math.min(limits.video_max_kbps * 1000, W * H * 8) }),
      keyFrameInterval: 2,
    });
    output.addVideoTrack(video, { frameRate: fps });

    let { mixed, note } = await mixSound(clips, total, fps, limits);
    let audio = null;
    if (mixed) {
      const quality = new Quality({ bitrate: limits.audio_kbps * 1000 });
      if (await canEncodeAudio('aac', { numberOfChannels: 2, sampleRate: mixed.sampleRate, quality })) {
        audio = new AudioBufferSource({ codec: 'aac', quality });
        output.addAudioTrack(audio);
      } else {
        note = 'This browser can’t encode AAC sound, so the video slides are silent.';
      }
    }
    await output.start();

    let sent = 0;
    for (let n = 0; n < total; n++) {
      signal?.throwIfAborted();
      for (const clip of clips) {
        const k = frameAt(clip, n);
        if (k === clip.shown) continue;
        clip.shown = k;
        const { value } = await clip.frames.next();
        if (value) clip.canvas = value.canvas;
      }
      drawSlide(ctx, project, env, i, 1);
      await video.add(n / fps, 1 / fps);
      // Sound goes in a second at a time, between the frames it belongs to.
      if (audio && ((n + 1) % fps === 0 || n === total - 1)) {
        const to = n === total - 1 ? mixed.length : Math.min(mixed.length, Math.round(((n + 1) / fps) * mixed.sampleRate));
        if (to > sent) await audio.add(slice(mixed, sent, to));
        sent = to;
      }
      onProgress((n + 1) / total);
      // Let the page breathe: the progress bar and the Cancel button live here too.
      if (n % 8 === 7) await new Promise((r) => setTimeout(r));
    }
    video.close();
    audio?.close();
    await output.finalize();
    return { blob: new Blob([output.target.buffer], { type: 'video/mp4' }), note };
  } catch (e) {
    await output.cancel().catch(() => {});
    throw e;
  } finally {
    for (const clip of clips) await clip.frames?.return?.().catch(() => {});
    inputs.forEach((input) => input.dispose());
  }
}

// ------------------------------------------------------------------- sound

function slice(buffer, from, to) {
  const part = new AudioBuffer({ length: to - from, numberOfChannels: buffer.numberOfChannels, sampleRate: buffer.sampleRate });
  for (let c = 0; c < buffer.numberOfChannels; c++) part.copyToChannel(buffer.getChannelData(c).subarray(from, to), c);
  return part;
}

/** One pass of a clip's sound: trimmed, in stereo, at the clip's speed and its own pitch. */
async function passOf(clip, fps) {
  const track = await clip.input.getPrimaryAudioTrack();
  if (!track || !(await track.canDecode())) return null;
  let rate = 0;
  let channels;
  for await (const { buffer, timestamp } of new AudioBufferSink(track).buffers(clip.start, clip.end)) {
    if (!channels) {
      rate = buffer.sampleRate;
      // As long as the pass of the picture, so that loops stay together.
      const samples = Math.max(1, Math.round((clip.count / fps) * clip.speed * rate));
      channels = [new Float32Array(samples), new Float32Array(samples)];
    }
    if (buffer.sampleRate !== rate) continue;
    const at = Math.round((timestamp - clip.start) * rate);
    for (let c = 0; c < 2; c++) {
      const data = buffer.getChannelData(Math.min(c, buffer.numberOfChannels - 1));
      const [skip, room] = [Math.max(0, -at), channels[c].length - Math.max(0, at)];
      if (room > 0 && skip < data.length) channels[c].set(data.subarray(skip, Math.min(data.length, skip + room)), Math.max(0, at));
    }
  }
  if (!channels) return null;
  const [left, right] = stretch(channels, rate, clip.speed);
  const pass = new AudioBuffer({ length: left.length, numberOfChannels: 2, sampleRate: rate });
  pass.copyToChannel(left, 0);
  pass.copyToChannel(right, 1);
  return pass;
}

async function mixSound(clips, total, fps, limits) {
  const audible = clips.filter((c) => c.sound);
  if (!audible.length) return {};
  const rate = limits.audio_hz;
  const mixer = new OfflineAudioContext(2, Math.ceil((total / fps) * rate), rate);
  let heard = 0;
  let note;
  for (const clip of audible) {
    const pass = await passOf(clip, fps).catch(() => null);
    if (!pass) {
      note = `The sound of ${nameOf(clip.el)} can’t be decoded by this browser, so it was left out.`;
      continue;
    }
    const source = new AudioBufferSourceNode(mixer, { buffer: pass, loop: clip.loop });
    source.connect(new GainNode(mixer, { gain: clip.volume })).connect(mixer.destination);
    source.start(0);
    heard++;
  }
  if (!heard) return { note };
  const mixed = await mixer.startRendering();
  limit([mixed.getChannelData(0), mixed.getChannelData(1)]);
  return { mixed, note };
}
