// Where client audio in the browser gets the bytes of a file (D-031, D-032):
// - web: from the server part of the host – data blocks of the app (`/__gp/blob`) and files the app has named in
//   `audio.open` (`/__gp/audio-file`);
// - web-standalone: from the page – data blocks (web-standalone.ts) and files the user has brought into the browser
//   (browser-files.ts).
// On Android the sound runs natively (android-audio.ts).
import type { AudioPipe } from "./audio.ts";
import { browserAudioPipe } from "./audio-browser.ts";
import { appInPage, type Environment } from "./window.ts";

async function load(url: string): Promise<Uint8Array> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(await r.text());
  return new Uint8Array(await r.arrayBuffer());
}

export function browserAudio(environment: Environment): AudioPipe {
  return browserAudioPipe(async ({ path, blob }) => {
    if (appInPage(environment)) {
      if (blob) {
        const { datablocks } = await import("./web-standalone.ts");
        const b = datablocks.get(blob);
        if (!b) throw new Error(`Data block ${blob} does not exist (any more)`);
        return b;
      }
      const { browserFile } = await import("./browser-files.ts");
      const d = path ? browserFile(path) : undefined;
      if (!d) throw new Error(`File is not in the browser: ${path}`);
      return new Uint8Array(await d.arrayBuffer());
    }
    return blob
      ? load(`/__gp/blob?${new URLSearchParams({ name: blob })}`)
      : load(`/__gp/audio-file?${new URLSearchParams({ path: path ?? "" })}`);
  });
}
