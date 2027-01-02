// Virtual module of dev/web-standalone-host.mjs: the app that is loaded into the page with web-standalone.
declare module "virtual:glacierpane-standalone-app" {
  export const appName: string;
  export const args: string[];
  export function loadApp(): Promise<unknown>;
}
