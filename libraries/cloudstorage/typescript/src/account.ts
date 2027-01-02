// Cloud account of an app (D-058): choose a provider, log in, remember the access – including the interface.
//
// Every app that has files in a cloud storage uses this instead of a login of its own. It offers the providers for which
// the app names its own app key (D-080); how to get one: libraries/cloudstorage/PROTOCOL.md.
//
//   const cloud = await CloudAccount.open(app, { appKeys: { dropbox: "…" }, onChange: () => … });
//   …
//   cloud.card({ note: "Keep your files in the cloud.", children: [Button({ … })] })  // settings
//   if (cloud.connected) await cloud.storage.read("/a.txt");
//
// Python: glacierpane_cloudstorage.account (built the same way). Protocol: libraries/cloudstorage/PROTOCOL.md.
import { type App, Button, type Child, Column, type El, Icon, Label, Row, SettingsSection, TextField, token } from "glacierpane";
import { type Access, type Account, Cloudstorage, CloudstorageError, type Provider } from "./index.ts";

/** Name under which it is stored in the data of the app. */
const STORE = "cloud";
/** The program may take this long to name its providers. */
const START_MS = 10_000;
const NO_KEY = 'CloudAccount: appKeys is missing. Every app needs its own app key at the provider, e.g. { dropbox: "…" } (libraries/cloudstorage/PROTOCOL.md).';

const TEXTS = {
  en: {
    title: "Cloud",
    unavailable: "Cloud storage is not available here.",
    connected: (who: string) => (who ? `Connected as ${who}` : "Connected"),
    disconnect: "Disconnect",
    connect: (n: string) => `Connect to ${n}…`,
    waiting: (n: string) => `Allow access in the browser window that just opened. Waiting for ${n}…`,
    open: (n: string) => `Open this page, allow access and paste the code ${n} shows you:`,
    code: (n: string) => `Code from ${n}`,
    finish: "Connect",
    cancel: "Cancel",
    useCode: "Use a code instead",
    rejected: (n: string) => `${n} did not accept this sign-in. The code may be too old or already used. Please connect again.`,
    denied: (n: string) => `Access was not allowed in ${n}.`,
    lost: (n: string) => `The app was closed while you were signing in to ${n}. Please connect again.`,
    offline: (n: string) => `${n} cannot be reached. Check your internet connection and connect again.`,
  },
};

/** What `account` needs from the app. */
export type CloudApp = Pick<App, "load" | "save" | "render" | "openUrl" | "onOpenUrl" | "urlSchemes" | "capabilities" | "platform">;

export interface CloudAccountOptions {
  /** Language of the interface (default: English). */
  language?: keyof typeof TEXTS;
  /** The app's own app key per provider (not secret); only these providers are offered. */
  appKeys: Record<string, string>;
  /** Access that the app used to remember itself; counts as long as nothing is remembered here. */
  previous?: { access?: Access | null; account?: Account | null } | null;
  /** After logging in and logging out. */
  onChange?: () => unknown;
}

interface Remembered {
  access: Access | null;
  account: Account | null;
}

export class CloudAccount {
  /** Providers that exist here and for which the app has an app key; empty: no cloud storage in this environment. */
  providers: Provider[] = [];
  access: Access | null = null;
  account: Account | null = null;
  /** Last error when logging in (also shown in the card). */
  error: string | null = null;
  private cs: Cloudstorage;
  private login: { chosen: Provider; url: string; code: string; pending: boolean } | null = null;
  private busy = false;

  private constructor(
    private readonly app: CloudApp,
    private readonly o: CloudAccountOptions,
  ) {
    this.cs = new Cloudstorage();
  }

  /** Ask for the providers and connect a remembered access. Works without a network and before `app.run()`. */
  static async open(app: CloudApp, o: CloudAccountOptions): Promise<CloudAccount> {
    if (!Object.values(o?.appKeys ?? {}).some(Boolean)) throw new Error(NO_KEY);
    const k = new CloudAccount(app, o);
    app.onOpenUrl((url) => k.back(url));
    const time = new Promise<Provider[]>((ok) => setTimeout(() => ok([]), START_MS).unref?.());
    k.providers = (await Promise.race([k.cs.providers(), time]).catch((): Provider[] => [])).filter((p) => o.appKeys[p.id]);
    const remembered = (await app.load<Remembered>(STORE)) ?? o.previous;
    const access = remembered?.access;
    // An access is valid only for the app key that was used to log in.
    if (access && k.key(access.provider) === access.appKey) {
      k.access = access;
      k.account = remembered?.account ?? null;
      await k.cs.connect(access);
    }
    // Take over what was remembered earlier – but only if the app keys are known (otherwise the access would be lost).
    if (o.previous?.access && k.available) await k.remember();
    return k;
  }

  private key(provider: string): string {
    return this.o.appKeys[provider] ?? "";
  }

  /** Is there any cloud storage here at all? */
  get available(): boolean {
    return this.providers.length > 0;
  }
  get connected(): boolean {
    return this.access !== null;
  }
  /** The connected provider. */
  get provider(): Provider | null {
    return this.providers.find((p) => p.id === this.access?.provider) ?? null;
  }
  /** Its display name, e.g. “Dropbox” (otherwise “Cloud”). */
  get name(): string {
    return this.provider?.name ?? "Cloud";
  }
  /** Files of the account; without a login every request fails with `auth`. */
  get storage(): Cloudstorage {
    return this.cs;
  }

  private remember(): Promise<void> {
    return this.app.save(STORE, { access: this.access, account: this.account } satisfies Remembered);
  }

  /** Does the browser come back here after agreeing? Only if it runs on this computer (D-049). */
  private redirectPossible(): boolean {
    return this.app.capabilities.has("url.open") && this.app.platform !== "browser" && this.app.platform !== "android";
  }

  private get t(): (typeof TEXTS)["en"] {
    return TEXTS[this.o.language ?? "en"];
  }

  /** Does the browser open this app after agreeing (Android, D-064)? Then the address for it, otherwise `null`. */
  private async startWithReturn(chosen: Provider): Promise<string | null> {
    if (!this.app.capabilities.has("url.opened") || !this.app.urlSchemes.length) return null;
    const { url, redirectUri } = await this.cs.loginStartApp(this.key(chosen.id), { provider: chosen.id });
    return this.app.urlSchemes.includes(redirectUri.split(":")[0]!.toLowerCase()) ? url : null;
  }

  /** The browser has opened the app after agreeing. Foreign and old replies (another `state`) do not count. */
  private async back(url: string): Promise<void> {
    const value = (u: string, name: string) => new URLSearchParams(u.split("?")[1]?.split("#")[0]).get(name);
    const state = value(url, "state");
    if (!state || this.connected) return;
    const a = this.login;
    if (!a) this.error = this.t.lost(this.providers[0]?.name ?? "Cloud");
    else if (value(a.url, "state") === state) await this.finish(url);
  }

  /**
   * Start logging in at a provider (default: the first one); opens the browser. `code`: without a return, the
   * provider shows a code.
   */
  async connect(provider?: string, o: { code?: boolean } = {}): Promise<void> {
    const chosen = this.providers.find((p) => p.id === provider) ?? this.providers[0];
    if (!chosen) return;
    this.error = null;
    const start = (redirect: boolean) => this.cs.loginStart(this.key(chosen.id), { provider: chosen.id, redirect });
    let pending = !o.code && this.redirectPossible();
    let url: string;
    try {
      const withReturn = o.code ? null : await this.startWithReturn(chosen);
      if (withReturn) {
        this.login = { chosen, url: withReturn, code: "", pending: true };
        void this.app.openUrl(withReturn).catch(() => {});
        return;
      }
      try {
        url = await start(pending);
      } catch (e) {
        if (!pending) throw e;
        pending = false; // no port free: with a code
        url = await start(false);
      }
    } catch (e) {
      this.error = this.message(e, chosen);
      return;
    }
    this.error = null; // the end of an earlier wait (switch to the code) is not an error of this login
    const a = (this.login = { chosen, url, code: "", pending });
    if (this.app.capabilities.has("url.open")) void this.app.openUrl(url).catch(() => {}); // the address is in the card anyway
    if (!pending) return;
    // Do not wait: the handler would otherwise block all further events.
    void this.cs
      .loginWait()
      .then((r) => this.registered(r))
      .catch((e: unknown) => {
        if (this.login !== a) return; // cancelled, or logged in with a code in the meantime
        a.pending = false;
        this.error = this.message(e, chosen);
      })
      .finally(() => this.app.render());
  }

  /** Finish the login with the code (or the whole address) that the provider has shown. */
  async finish(code: string): Promise<void> {
    if (!code.trim() || this.busy) return;
    this.busy = true;
    this.error = null;
    const a = this.login;
    try {
      await this.registered(await this.cs.loginFinish(code.trim()));
    } catch (e) {
      this.error = /:\/\/.*[?&]error=/.test(code) ? this.t.denied(a?.chosen.name ?? this.name) : this.message(e, a?.chosen);
      // After the return from the browser there is nothing left to correct: from the start.
      if (a?.pending && this.login === a) this.login = null;
    } finally {
      this.busy = false;
    }
  }

  private async registered(r: Remembered): Promise<void> {
    this.access = r.access;
    this.account = r.account;
    this.login = null;
    this.error = null;
    await this.remember();
    await this.o.onChange?.();
  }

  /** Errors when logging in, so that the user knows what to do. */
  private message(e: unknown, chosen?: Provider): string {
    const name = chosen?.name ?? this.name;
    if (e instanceof CloudstorageError && e.code === "auth") return this.t.rejected(name);
    if (e instanceof CloudstorageError && e.code === "network") return this.t.offline(name);
    return e instanceof Error ? e.message : String(e);
  }

  async cancel(): Promise<void> {
    this.login = null;
    this.error = null;
    await this.cs.loginCancel().catch(() => {});
  }

  /** Log out: forget the access on this device. */
  async disconnect(): Promise<void> {
    this.cs.quit();
    this.cs = new Cloudstorage();
    this.access = null;
    this.account = null;
    await this.remember();
    await this.o.onChange?.();
  }

  /** End the program (when closing the app). */
  close(): void {
    this.cs.quit();
  }

  /**
   * Section for the settings (`SettingsSection`, D-067): choose a provider, log in, log out. `note` explains what
   * the app needs the cloud for (only without a login); `children` are below as soon as it is connected.
   */
  card(o: { note?: string; children?: Child[] } = {}): El {
    const t = this.t;
    return SettingsSection(
      { title: this.connected ? this.name : t.title, icon: "cloud", key: "cloud" },
      this.content(t, o),
      this.error ? Label(this.error, { key: "cloud-error", foreground: token("danger") }) : null,
    );
  }

  private content(t: (typeof TEXTS)["en"], o: { note?: string; children?: Child[] }): El {
    if (!this.available) return Label(t.unavailable, { variant: "muted" });
    if (this.connected) {
      const who = [this.account?.name, this.account?.email].filter(Boolean).join(" · ");
      return Column(
        { gap: 8 },
        Row(
          { gap: 8, align: "center" },
          Icon("circle-check", { size: 16 }),
          Label(t.connected(who), { grow: 1 }),
          Button({ label: t.disconnect, icon: "log-out", variant: "ghost", onClick: () => this.disconnect() }),
        ),
        o.children ?? [],
      );
    }
    const a = this.login;
    if (a) {
      const go = () => this.finish(a.code);
      if (a.pending)
        return Column(
          { gap: 8 },
          Label(t.waiting(a.chosen.name), { variant: "muted" }),
          Row(
            { gap: 8 },
            Button({ label: t.cancel, onClick: () => this.cancel() }),
            Button({ label: t.useCode, variant: "ghost", onClick: () => this.connect(a.chosen.id, { code: true }) }),
          ),
        );
      return Column(
        { gap: 8 },
        Label(t.open(a.chosen.name), { variant: "muted" }),
        TextField({ value: a.url, readOnly: true }),
        Row(
          { gap: 8, align: "end" },
          TextField({ label: t.code(a.chosen.name), value: a.code, onChange: (v) => (a.code = v), onSubmit: go, grow: 1 }),
          Button({ label: t.finish, variant: "primary", disabled: !a.code.trim() || this.busy, onClick: go }),
          Button({ label: t.cancel, variant: "ghost", onClick: () => this.cancel() }),
        ),
      );
    }
    return Column(
      { gap: 8, align: "start" },
      o.note ? Label(o.note, { variant: "muted" }) : null,
      ...this.providers.map((p, i) => Button({ label: t.connect(p.name), icon: "log-in", variant: i === 0 ? "primary" : "secondary", key: p.id, onClick: () => this.connect(p.id) })),
    );
  }
}
