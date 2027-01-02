# Glacierpane

A framework for modern, office-like desktop apps. You write the app in Python or TypeScript and describe *what* is in
the window; Glacierpane draws it, handles keyboard, focus, dialogs and themes, and packages the result as a normal
program.

![A table with a pie chart, drawn by Glacierpane](docs/images/table.png)

> **Early stage.** The protocol is at version 0.2 and can still change. There are no packages on PyPI or npm yet; for now
> you work with a clone of this repository.

## What an app looks like

```python
from glacierpane import App, Button, Column, Label, TitleBar

app = App(id="com.example.counter", name="Counter")
count = 0

def increase():
    global count
    count += 1

@app.window
def view():
    return Column(
        TitleBar("Counter"),
        Column(Label(f"Clicked {count} times"), Button("Click me", on_click=increase), padding=16, gap=8),
    )

app.run()
```

There is no HTML, no CSS and no callback that updates the window: after every event Glacierpane calls `view` again and
changes only what is different. The same app in TypeScript looks almost the same, see
[`hello.py`](examples/hello/hello.py) and [`hello.ts`](examples/hello/hello.ts).

## Try it

You need Linux (developed on Fedora; Ubuntu, Arch and openSUSE are prepared) and [`just`](https://just.systems)
(`sudo dnf install just`).

```bash
git clone https://github.com/ze-developer/glacierpane
cd glacierpane
just run table py
```

The first time this sets up everything: system packages (it shows the commands and asks before `sudo`), then Rust, Node
and pnpm in your home directory. Then it compiles for a few minutes; later starts take a moment.

| Command | |
|---|---|
| `just run collection ts` | grouped list, dialogs, playback bar |
| `just run notes py` | notes, synced between devices via Dropbox |
| `just run hello ts --browser` | the interface in the browser, with hot reload |
| `just app ~/my_app.py` | start an app of your own |
| `just package collection rpm` | build a package for installing |
| `just` | all commands |

## Where it runs

| | Apps in Python | Apps in TypeScript |
|---|---|---|
| Linux (`rpm`) | ✔ | ✔ |
| Windows (`msi`) | ✔ | ✔ |
| Android (`apk`) | – | ✔ |
| Browser, app on a server | ✔ | ✔ |
| Entirely in the browser | – | ✔ |

macOS and iOS are planned.

**App on a server:** there is no login yet. By default only your own computer reaches the app; if you open it with
`GLACIERPANE_ADDRESS`, everybody who reaches the address can use the app and its files. So do this only in networks you
trust.

## How it works

An app and its window are two programs that talk to each other in JSON. The **host** draws (today with Tauri and the web
view of the system), the **SDK** translates between a language and the protocol. The protocol knows nothing about HTML, so
other hosts and other languages can be added without changing the apps.

| Folder | Content |
|---|---|
| [`spec/`](spec/) | the protocol – the one source |
| [`codegen/`](codegen/) | generators: specification → code per language |
| [`variants/`](variants/) | hosts (today `web`) |
| [`sdks/`](sdks/) | SDKs (`python`, `typescript`) |
| [`conformance/`](conformance/) | tests against specification, SDKs and hosts |
| [`libraries/`](libraries/) | additions for apps: buffers, audio, music info, drives, cloud storage, folder sync, PDF |
| [`packager/`](packager/) | builds packages for installing |
| [`examples/`](examples/) | example apps |

## Documentation

- [Architecture and protocol](docs/DESIGN.md)
- [Development environment, your own apps, Android, Windows](docs/DEVELOPMENT.md)
- [Packaging and distributing apps](docs/DISTRIBUTION.md)
- [Autofill: what an app has to take care of](docs/AUTOFILL.md)
- [Decisions and their reasons](docs/DECISIONS.md)
- [Plan for components of your own](docs/EXTENSIONS.md)
- [Changes](CHANGELOG.md)

Questions and bug reports are welcome, see [CONTRIBUTING.md](CONTRIBUTING.md); security problems please as described in
[SECURITY.md](SECURITY.md).

## License

[Apache-2.0](LICENSE). You may use Glacierpane in any app, also a commercial one with closed source. If you pass it on,
keep the license and the notice in [`NOTICE`](NOTICE).
