// Cloud account (D-058): Python and TypeScript behave the same – providers, login with a code, restart, own app key,
// takeover from earlier versions, disconnecting. Against the mock, without a network.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CloudAccount, type CloudAccountOptions, type CloudApp } from "../libraries/cloudstorage/typescript/src/account.ts";

const repo = resolve(import.meta.dirname, "..");
const target = process.env.GLACIERPANE_TARGET ?? join(repo, "target", userInfo().username);
const program = join(target, "release/glacierpane-dropbox-mock");

const EXPECTED = {
  provider: ["dropbox"],
  before: [false, "Cloud", ["Cloud", "What for", "Connect to Dropbox…"]],
  wrong: [false, true],
  connected: [true, "Dropbox", ["Dropbox", "Connected as Mock · mock@example.invalid", "Disconnect"]],
  restart: [true, "x"],
  other_id: false,
  earlier: [true, true],
  unregistered_stays: false,
  change: 1,
  without_key: true,
  // Return via the scheme of the app (D-064): a foreign state does not count, rejected, connected, app had ended.
  back: [["waiting", false], [false, true, false], [true, false], [false, true]],
};

describe.skipIf(!existsSync(program))("Cloud account", () => {
  let mock: ChildProcess;
  beforeAll(async () => {
    process.env.GLACIERPANE_TARGET = target;
    mock = spawn(program, ["0"], { stdio: ["ignore", "pipe", "inherit"] });
    const row = await new Promise<string>((ok) => createInterface({ input: mock.stdout! }).once("line", ok));
    process.env.GLACIERPANE_DROPBOX_BASE = /http:\/\/[\d.:]+/.exec(row)![0];
  });
  afterAll(() => void mock.kill());

  it("python", async () => {
    const paths = ["sdks/python", "libraries/cloudstorage/python"].map((p) => join(repo, p)).join(":");
    const { stdout } = await promisify(execFile)("python3", [join(import.meta.dirname, "cloud_account.py")], { env: { ...process.env, PYTHONPATH: paths }, timeout: 20000 });
    expect(JSON.parse(stdout)).toEqual(EXPECTED);
  }, 25000);

  it("typescript", async () => {
    type Data = Map<string, string>;
    let opened = "";
    let receiver: (u: string) => unknown = () => {};
    let capable: string[] = [];
    const app = (d: Data): CloudApp => ({
      load: async <T>(n: string) => (d.has(n) ? (JSON.parse(d.get(n)!) as T) : null),
      save: async (n: string, w: unknown) => void d.set(n, JSON.stringify(w)),
      render: () => {},
      openUrl: async (u) => void (opened = u),
      onOpenUrl(h) {
        receiver = h;
        return this as never;
      },
      urlSchemes: ["db-key1"],
      capabilities: new Set(capable),
      platform: "browser",
    });
    const using = async <T>(d: Data, o: Partial<CloudAccountOptions>, f: (k: CloudAccount) => T | Promise<T>): Promise<T> => {
      const k = await CloudAccount.open(app(d), { appKeys: { dropbox: "mock" }, ...o });
      try {
        return await f(k);
      } finally {
        k.close();
      }
    };
    type Node = { props?: Record<string, unknown>; children?: unknown[] };
    const texts = (el: unknown): string[] => {
      const { props = {}, children = [] } = (el ?? {}) as Node;
      return [...["title", "text", "label"].flatMap((k) => (props[k] ? [String(props[k])] : [])), ...children.flatMap(texts)];
    };
    const data: Data = new Map();
    let change = 0;
    const out: Record<string, unknown> = {};
    await using(data, { onChange: () => void change++ }, async (k) => {
      out.provider = k.providers.map((p) => p.id);
      out.before = [k.connected, k.name, texts(k.card({ note: "What for" }))];
      await k.connect();
      await k.finish("wrong");
      out.wrong = [k.connected, !!k.error];
      await k.finish("mock-code");
      out.connected = [k.connected, k.name, texts(k.card({ note: "What for" }))];
      await k.storage.write("/a.txt", "x");
    });
    const old = JSON.parse(data.get("cloud")!) as CloudAccountOptions["previous"];
    out.restart = await using(data, {}, async (k) => [k.connected, new TextDecoder().decode((await k.storage.read("/a.txt")).data)]);
    out.other_id = await using(data, { appKeys: { dropbox: "other" } }, (k) => k.connected);
    const fresh: Data = new Map();
    await using(fresh, { previous: old }, async (k) => {
      out.earlier = [k.connected, fresh.has("cloud")];
      await k.disconnect();
    });
    out.unregistered_stays = await using(fresh, { previous: old }, (k) => k.connected);
    out.change = change;
    out.without_key = await using(new Map(), { appKeys: {} }, () => false).catch((e: Error) => e.message.includes("app key"));
    capable = ["url.open", "url.opened"];
    const back_url: unknown[] = [];
    const back = async (rest: string) => receiver(`db-key1://2/token?${rest}`);
    await using(new Map(), { appKeys: { dropbox: "key1" } }, async (k) => {
      await k.connect();
      back_url.push([texts(k.card()).some((t) => t.startsWith("Allow access")) ? "waiting" : "", opened.includes("localhost")]);
      expect(opened).toContain("redirect_uri=db-key1%3A%2F%2F2%2Ftoken");
      const state = () => new URL(opened).searchParams.get("state");
      await back("code=mock-code&state=foreign");
      const foreign = k.connected || !!k.error;
      await back(`error=access_denied&state=${state()}`);
      back_url.push([foreign, !!k.error?.includes("not allowed"), k.connected]);
      await k.connect();
      await back(`code=mock-code&state=${state()}`);
      back_url.push([k.connected, !!k.error]);
    });
    await using(new Map(), { appKeys: { dropbox: "key1" } }, async (k) => {
      await back("code=mock-code&state=old");
      back_url.push([k.connected, !!k.error?.includes("closed")]);
    });
    out.back = back_url;
    expect(out).toEqual(EXPECTED);
  }, 25000);
});
