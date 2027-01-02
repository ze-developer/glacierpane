// Field detection and filling in of the browser extension (D-057, browser/content.js).
// From end to end with a real Chromium: dev/browser-test.mjs.
import { beforeAll, describe, expect, it } from "vitest";

type Fields = { kind: string; fields: Record<string, HTMLElement> } | null;
let extension: { fields(el: Element): Fields; fill(f: NonNullable<Fields>, w: Record<string, string>): void };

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
    expect(f).toEqual({ kind: "login", fields: { username: $("u"), password: $("p") } });
  });

  it("from the password field: the text field before it, a matching one rather than the last", () => {
    const $ = page(`<form><input id=u type=email><input id=x name=code><input id=p type=password></form>`);
    expect(extension.fields($("p"))!.fields.username).toBe($("u"));
  });

  it("a search field and a text field after the password are not login fields", () => {
    const $ = page(`<form><input id=u><input id=p type=password><input id=n name=note></form><input id=s type=search>`);
    expect(extension.fields($("n"))).toBeNull();
    expect(extension.fields($("s"))).toBeNull();
  });

  it("login in two steps: only the user name, if it is unambiguous", () => {
    const $ = page(`<form><input id=u autocomplete=username><button>Next</button></form><input id=t name=city>`);
    expect(extension.fields($("u"))).toEqual({ kind: "login", fields: { username: $("u") } });
    expect(extension.fields($("t"))).toBeNull();
  });

  it("hidden and disabled fields do not count", () => {
    const $ = page(`<form><input id=u><input id=h type=password style="display:none"><input id=d type=password disabled></form>`);
    expect(extension.fields($("u"))).toBeNull();
  });

  it("current password before the new one", () => {
    const $ = page(`<form><input id=u type=email><input id=new type=password autocomplete=new-password><input id=old type=password autocomplete=current-password></form>`);
    expect(extension.fields($("u"))!.fields.password).toBe($("old"));
  });
});

describe("Other kinds of data (D-079)", () => {
  it("card: by autocomplete, the security code may be a password field", () => {
    const $ = page(`<form><input id=n autocomplete=cc-number><input id=e autocomplete="billing cc-exp"><input id=c type=password name=cvc></form>`);
    expect(extension.fields($("n"))).toEqual({ kind: "card", fields: { cardNumber: $("n"), cardExpiry: $("e"), cardCode: $("c") } });
    expect(extension.fields($("c"))!.kind).toBe("card");
  });

  it("address: by names too, but not a single field", () => {
    const $ = page(`<form><input id=a name=firstName><label for=b>Street</label><input id=b><input id=z name=zip><input id=m type=email></form><input id=c name=city>`);
    expect(extension.fields($("b"))).toEqual({ kind: "address", fields: { givenName: $("a"), street: $("b"), postalCode: $("z"), email: $("m") } });
    expect(extension.fields($("m"))!.kind).toBe("address");
    page(`<input id=c name=city>`);
    expect(extension.fields(document.getElementById("c")!)).toBeNull();
  });

  it("one-time code", () => {
    const $ = page(`<form><input id=o autocomplete=one-time-code></form>`);
    expect(extension.fields($("o"))).toEqual({ kind: "code", fields: { oneTimeCode: $("o") } });
  });

  it("an e-mail field next to a password belongs to the login", () => {
    const $ = page(`<form><input id=f name=firstName><input id=u type=email><input id=p type=password></form>`);
    expect(extension.fields($("u"))).toEqual({ kind: "login", fields: { username: $("u"), password: $("p") } });
  });

  it("custom: what fields.js of the app names, only usable and visible fields", () => {
    const $ = page(`<input id=a><textarea id=t></textarea><input id=h style="opacity:0"><input id=x>`);
    const g = globalThis as { glacierpaneFields?: (el: Element) => unknown };
    g.glacierpaneFields = (el) => (el.id === "x" ? null : { article: $("a"), text: $("t"), hidden: $("h"), "bad name": $("x") });
    try {
      expect(extension.fields($("a"))).toEqual({ kind: "custom", fields: { "custom:article": $("a"), "custom:text": $("t") } });
      expect(extension.fields($("x"))).toBeNull();
    } finally {
      delete g.glacierpaneFields;
    }
  });
});

describe("Filling in", () => {
  it("only fields that are visible at that moment", () => {
    const $ = page(`<form><div id=d><input id=n autocomplete=cc-number></div><input id=e autocomplete=cc-exp></form>`);
    const f = extension.fields($("e"))!;
    $("d").style.opacity = "0";
    extension.fill(f, { cardNumber: "4111", cardExpiry: "12/29", cardCode: "123" });
    expect([$("n").value, $("e").value]).toEqual(["", "12/29"]);
  });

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
