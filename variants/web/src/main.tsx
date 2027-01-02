import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RuntimeContext } from "./context.ts";
import { HostApp } from "./HostApp.tsx";
import { createAudioPipe } from "./audio.ts";
import { Runtime } from "./runtime.ts";
import { createTransport } from "./transport.ts";
import { appInPage, browserEnvironment, createWindowApi } from "./window.ts";
import "./styles.css";

async function boot() {
  const inPage = appInPage(browserEnvironment());
  const [transport, win, audio] = await Promise.all([
    inPage ? import("./web-standalone.ts").then((m) => m.standalonePipe()) : createTransport(),
    createWindowApi(),
    // web, web-standalone: sound in the page (audio library as WebAssembly); Android: natively in the app; otherwise
    // the program glacierpane-audio.
    browserEnvironment() === "android"
      ? import("./android-audio.ts").then((a) => a.androidAudioPipe())
      : browserEnvironment() === "web" || inPage ? import("./audio-sources.ts").then((q) => q.browserAudio(browserEnvironment())) : createAudioPipe(),
  ]);
  const runtime = new Runtime(transport, win, audio);
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <RuntimeContext.Provider value={runtime}>
        <HostApp />
      </RuntimeContext.Provider>
    </StrictMode>,
  );
  await runtime.start();
  if (browserEnvironment() === "android") await import("./back.ts").then((z) => z.setupBack(runtime));
  if (inPage) await import("./web-standalone.ts").then((m) => m.startStandaloneApp());
}

boot().catch((e: unknown) => {
  console.error(e);
  document.body.textContent = `The Glacierpane host could not start: ${(e as Error).message}`;
});
