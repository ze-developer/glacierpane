# Contributing

Thank you for helping. Glacierpane is a small project at an early stage, so please be patient with replies.

## Reporting a bug

Open an issue with what you did, what you expected and what happened, plus your system, the language of the app and the
last lines of the output. A short app that shows the problem helps most.

## Suggesting a change

For anything bigger than a small fix, please open an issue first. Many questions have been decided before:
[`docs/DECISIONS.md`](docs/DECISIONS.md) says what and why.

## Changing code

1. [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md) explains the setup; `just run table py` does most of it by itself.
2. [`AGENTS.md`](AGENTS.md) says what belongs where (host, protocol, SDK, library, app). It applies to people and to AI
   tools alike.
3. Run `just check` before the commit. The same checks run on GitHub for every pull request.
4. Everything in the repository is in English.

If you use AI tools: you are responsible for what you submit. Read and test it first.

## License of contributions

Contributions are under the [Apache License 2.0](LICENSE), as its section 5 says; there is no separate agreement. If you
like, add your name or alias to [`AUTHORS`](AUTHORS) in your first pull request.
