// Field detection and filling in of the browser extension (D-057, browser/content.js).
// From end to end with a real Chromium: dev/browser-test.mjs.
import { beforeAll, describe, expect, it } from "vitest";

type Fields = { user: HTMLInputElement | null; password: HTMLInputElement | null; kinds: string[] } | null;
let extension: { fields(el: Element): Fields; fill(f: NonNullable<Fields>, w: { username?: string; password?: string }): void };

beforeAll(async () => {
  // @ts-expect-error – plain script without types
  await import("../browser/content.js");
  extension = (globalThis as unknown as { __glacierpaneAutofill: typeof extension }).__glacierpaneAutofill;
});

const page = (html: string) => {
  document.body.innerHTML = html;
  return (id: string) => document.getElementById(id) as HTMLInputElement;
};

describe("Finding fields", () => {
  it("user name and password in a form, starting from the user field", () => {
    const $ = page(`<form><input id=u name=identity><input id=p type=password><button>Login</button></form>`);
    const f = extension.fields($("u"))!;
    expect(f.user).toBe($("u"));
    expect(f.password).toBe($("p"));
    expect(f.kinds).toEqual(["username", "password"]);
  });

  it("from the password field: the text field before it, a matching one rather than the last", () => {
    const $ = page(`<form><input id=u type=email><input id=x name=code><input id=p type=password></form>`);
    expect(extension.fields($("p"))!.user).toBe($("u"));
  });

  it("a search field and a text field after the password are not login fields", () => {
    const $ = page(`<form><input id=u><input id=p type=password><input id=n name=note></form><input id=s type=search>`);
    expect(extension.fields($("n"))).toBeNull();
    expect(extension.fields($("s"))).toBeNull();
  });

  it("login in two steps: only the user name, if it is unambiguous", () => {
    const $ = page(`<form><input id=u autocomplete=username><button>Next</button></form><input id=t name=city>`);
    expect(extension.fields($("u"))!.kinds).toEqual(["username"]);
    expect(extension.fields($("t"))).toBeNull();
  });

  it("hidden and disabled fields do not count", () => {
    const $ = page(`<form><input id=u><input id=h type=password style="display:none"><input id=d type=password disabled></form>`);
    expect(extension.fields($("u"))).toBeNull();
  });

  it("current password before the new one", () => {
    const $ = page(`<form><input id=u type=email><input id=new type=password autocomplete=new-password><input id=old type=password autocomplete=current-password></form>`);
    expect(extension.fields($("u"))!.password).toBe($("old"));
  });
});

describe("Filling in", () => {
  it("sets values as if typed, reports input/change and colors green until the user types", () => {
    const $ = page(`<form><input id=u><input id=p type=password></form>`);
    const reported: string[] = [];
    $("p").addEventListener("input", () => reported.push("input"));
    $("p").addEventListener("change", () => reported.push("change"));
    extension.fill(extension.fields($("u"))!, { username: "anna", password: "x7#" });
    expect($("u").value).toBe("anna");
    expect($("p").value).toBe("x7#");
    expect(reported).toEqual(["input", "change"]);
    expect($("p").style.backgroundColor).toBe("rgb(220, 252, 231)");
  });
});
