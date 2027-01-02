// Programs of libraries on Android: no processes of their own run there. The native part of the app
// (src-android/src/programs.rs) runs the same library in a thread and exchanges the same JSON lines as the program
// does over stdin/stdout. The libraries' wrappers notice nothing but the different route
// (`__glacierpaneBrowserHost.startProgram`).
import { Channel, invoke } from "@tauri-apps/api/core";

export async function startProgram(
  name: string,
  atRow: (row: string) => void,
  ended: (error?: string) => void,
): Promise<{ send(row: string): void; stop(): void }> {
  const channel = new Channel<string | null>();
  channel.onmessage = (row) => (row === null ? ended() : atRow(row));
  let id: number;
  try {
    id = await invoke<number>("gp_start_program", { name, channel });
  } catch (e) {
    throw e instanceof Error ? e : new Error(String(e));
  }
  return {
    send: (row) => void invoke("gp_send_program", { id, row }).catch((e: unknown) => ended(String(e))),
    stop: () => void invoke("gp_stop_program", { id }).catch(() => {}),
  };
}
