// Client audio on Android (D-047): the audio library runs natively in the app (src-android/src/sound.rs), not as
// WebAssembly in the page. So it keeps playing in the background and reads files from the phone while playing.
import { Channel, invoke } from "@tauri-apps/api/core";
import { base64 } from "./android-files.ts";
import type { AudioPipe } from "./audio.ts";

export function androidAudioPipe(): AudioPipe {
  return {
    present: async () => true,
    async start(atRow) {
      const rows = new Channel<string>();
      rows.onmessage = atRow;
      await invoke("gp_sound_start", { rows });
    },
    async send(row) {
      const { op, blob } = JSON.parse(row) as { op: string; blob?: string };
      if (op === "open" && blob) {
        // Data blocks of the app are in the page (web-standalone.ts).
        const { datablocks } = await import("./web-standalone.ts");
        const b = datablocks.get(blob);
        if (b) await invoke("gp_sound_block", { name: blob, base64: base64(b) });
      }
      await invoke("gp_sound", { row });
    },
  };
}
