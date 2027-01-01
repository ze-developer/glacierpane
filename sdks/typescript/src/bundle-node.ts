// Only Node: does the app run from a finished app bundle (docs/DISTRIBUTION.md, section 4)?
// The bundled code names the folder in GLACIERPANE_BUNDLE (src/package/glacierpane.ts).
// Layout: app/, glacierpane/ (host and programs), icons/.
import { join } from "node:path";

/** Folder of the bundle or `undefined` (development). */
export const bundleFolder = (): string | undefined => process.env.GLACIERPANE_BUNDLE || undefined;

/** Host in the bundle (step 3 of the host search). */
export function hostInBundle(): string | undefined {
  const folder = bundleFolder();
  return folder && join(folder, "glacierpane", process.platform === "win32" ? "glacierpane-host.exe" : "glacierpane-host");
}
