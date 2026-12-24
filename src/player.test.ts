import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { highlightExtension } from "./highlight.ts";
import { createPlayer, type Player, type Status } from "./player.ts";
import type { Rendered } from "./render.ts";

/**
 * The parts of an audio element the player leans on, with the arrival of
 * data in the test's hands: the time between a new source and `arrive()` is
 * where these bugs live.
 */
class FakeAudio extends EventTarget {
  paused = true;
  ended = false;
  readyState = 0;
  currentTime = 0;
  /** How many sources it has been handed. */
  loads = 0;
  private waiting: { resolve: () => void; reject: (error: Error) => void }[] = [];

  /** A new source drops the data, pauses, and aborts a play() still waiting, as a browser does. */
  set src(_url: string) {
    this.loads++;
    this.readyState = 0;
    this.paused = true;
    this.abort();
  }

  removeAttribute(): void {
    this.readyState = 0;
  }

  play(): Promise<void> {
    if (this.paused) queueMicrotask(() => this.dispatchEvent(new Event("play")));
    this.paused = false;
    return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
  }

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.abort();
    queueMicrotask(() => this.dispatchEvent(new Event("pause")));
  }

  /** The source has loaded: there is a frame to start on. */
  arrive(): void {
    this.readyState = 4;
    this.dispatchEvent(new Event("loadeddata"));
  }

  /** The play() asked for takes effect. */
  begin(): void {
    for (const play of this.waiting.splice(0)) play.resolve();
  }

  private abort(): void {
    for (const play of this.waiting.splice(0)) play.reject(new Error("AbortError"));
  }
}

const NOTE = "First paragraph here.\n\nSecond paragraph here.\n\nThird paragraph here.";
const SECOND = NOTE.indexOf("Second");
const RENDERED: Rendered = { audio: new Uint8Array(4), marks: [{ start: 0, end: 5, startMs: 0, endMs: 900 }] };

/** The editor as far as the player goes: its state, and nothing on screen. */
function editor(): EditorView {
  const view = {
    state: EditorState.create({ doc: NOTE, extensions: highlightExtension }),
    dispatch(spec: TransactionSpec) {
      view.state = view.state.update(spec).state;
    },
    dom: { isConnected: true, offsetParent: null },
    scrollDOM: new EventTarget(),
  };
  return view as unknown as EditorView;
}

/** Long enough for every promise already able to settle to have settled. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

let audio: FakeAudio;
let player: Player;
let status: Status;

beforeEach(() => {
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  vi.stubGlobal(
    "Audio",
    class extends FakeAudio {
      constructor() {
        super();
        audio = this;
      }
    },
  );
  player = createPlayer({
    config: () => ({
      apiBase: "",
      apiKey: "key",
      voiceId: "voice",
      model: "model",
      http: () => Promise.reject(new Error("every passage is cached")),
    }),
    cache: { get: async () => RENDERED, put: async () => undefined },
    follow: () => false,
    detectLanguage: () => false,
    voiceLocale: () => "en-US",
    isIos: false,
    voiceFor: async () => null,
    onState: (state) => {
      status = state.status;
    },
    onError: (message) => {
      throw new Error(message);
    },
    onPaint: () => undefined,
  });
});

afterEach(() => {
  player.stop();
  vi.unstubAllGlobals();
});

/** Passage number `count` has been handed to the element, its data still on the way. */
const loaded = (count: number): Promise<void> => vi.waitFor(() => expect(audio.loads).toBe(count), { interval: 1 });

async function arriveAndBegin(): Promise<void> {
  audio.arrive();
  await settle();
  audio.begin();
  await settle();
}

async function startPlaying(): Promise<void> {
  player.start(editor());
  await loaded(1);
  await arriveAndBegin();
  expect(status).toBe("playing");
}

describe("jumping while the passage before is still starting", () => {
  it("plays the new passage when the old one was waiting for its data", async () => {
    player.start(editor());
    await loaded(1);
    player.goTo(SECOND);
    await loaded(2);
    await arriveAndBegin();
    expect(audio.paused).toBe(false);
    expect(status).toBe("playing");
  });

  it("plays the new passage when the old one's play() was waiting to settle", async () => {
    player.start(editor());
    await loaded(1);
    audio.arrive();
    await settle();
    expect(audio.paused).toBe(false);
    player.goTo(SECOND);
    await loaded(2);
    await arriveAndBegin();
    expect(audio.paused).toBe(false);
    expect(status).toBe("playing");
  });
});

describe("pausing while a passage is loading", () => {
  /** Into the second passage from the first, its data still on the way and the bar still showing pause. */
  async function betweenPassages(): Promise<void> {
    await startPlaying();
    player.goTo(SECOND);
    await loaded(2);
    await settle();
    expect(status).toBe("playing");
  }

  it("stays paused when the data arrives", async () => {
    await betweenPassages();
    player.toggle();
    await arriveAndBegin();
    expect(audio.paused).toBe(true);
    expect(status).toBe("paused");
  });

  it("plays on the next press, before the data arrives or after", async () => {
    await betweenPassages();
    player.toggle();
    player.toggle();
    await arriveAndBegin();
    expect(status).toBe("playing");

    player.toggle();
    await settle();
    expect(status).toBe("paused");
    player.toggle();
    await settle();
    audio.begin();
    await settle();
    expect(audio.paused).toBe(false);
    expect(status).toBe("playing");
  });
});
