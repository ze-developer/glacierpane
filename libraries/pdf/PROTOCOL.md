# Protocol of `glacierpane-pdf`

JSON lines via stdin/stdout, as with the other libraries. First comes `{"event": "hello", "name":
"glacierpane-pdf", "version": …}`. Every request has `id` and `op`; reply `{"re": id, "ok": true, "result":
{…}}` or `{"re": id, "ok": false, "error": {"code", "message"}}`.
Requests run side by side. Everything happens on this computer, without a network.

| `op` | Fields | Result |
|---|---|---|
| `open` | `data` (Base64) or `file` (path) | `{doc, pages: [{width, height}]}` in points (1/72 inch) |
| `text` | `doc`, `page` | `{lines: [{text, x, y, width, size}]}` |
| `codes` | `doc`, `page` | `{codes: [{format, value, encoding, x, y, width, height}]}`, the largest first |
| `render` | `doc`, `page`, `width` (Pixel, Standard 1200) | `{width, height, png}` (Base64) |
| `close` | `doc` | `{}` |
| `quit` | | the program ends |

- `page` counts from 0. Positions in points from the top left; `y` of a text line is its baseline.
- `lines`: text of a line that stands together; columns of a table are entries of their own with the same `y`.
  Scanned pages have no text (no text recognition). Rotated and slanted text (margin, watermark) is left out.
- `format` and `encoding` have the same names as in the component `Barcode` (D-059): with them the host draws
  the same code anew, also with binary data (`latin1`: one byte per character).
- Error codes: `password` (protected), `invalid` (not readable), `other`.
- Limits: 100 MB per file, 6000 pixels per side of the image.
