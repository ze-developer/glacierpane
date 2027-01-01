//! Find barcodes on a page.
//!
//! The readers (zxing) expect the code large and in the middle. So first look for dense dark patches and read each one
//! separately with a white margin; only if that finds nothing, the whole page.

use std::collections::HashSet;

use rxing::{BarcodeFormat, DecodeHints, RXingResult, RXingResultMetadataType, RXingResultMetadataValue};

#[derive(Debug, Clone, PartialEq)]
pub struct Code {
    /// Name as in the component `Barcode`.
    pub format: &'static str,
    pub value: String,
    /// One byte per character (binary data) instead of UTF-8.
    pub latin1: bool,
    /// Position in points from the top left.
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

const FORMATS: &[(BarcodeFormat, &str)] = &[
    (BarcodeFormat::QR_CODE, "qr"),
    (BarcodeFormat::AZTEC, "aztec"),
    (BarcodeFormat::DATA_MATRIX, "datamatrix"),
    (BarcodeFormat::PDF_417, "pdf417"),
    (BarcodeFormat::CODE_128, "code128"),
    (BarcodeFormat::CODE_39, "code39"),
    (BarcodeFormat::CODE_93, "code93"),
    (BarcodeFormat::CODABAR, "codabar"),
    (BarcodeFormat::EAN_8, "ean8"),
    (BarcodeFormat::EAN_13, "ean13"),
    (BarcodeFormat::UPC_A, "upca"),
    (BarcodeFormat::ITF, "itf"),
];
/// These formats hardly check themselves: short finds are usually chance (text, lines).
const WEAK: &[&str] = &["code39", "codabar", "itf"];
const BARS: &[&str] = &["code128", "code39", "code93", "codabar", "ean8", "ean13", "upca", "itf"];
/// Grid for the search for patches, in pixels.
const CELL: usize = 6;
const MAX_BLOBS: usize = 40;

struct Blob {
    x0: usize,
    y0: usize,
    x1: usize,
    y1: usize,
}

/// Set long thin lines (frames, fold marks) to white: if one touches the code, everything would be connected otherwise.
fn without_lines(gray: &[u8], width: usize, height: usize, point_per_pixel: f32) -> Vec<u8> {
    let long = (110.0 / point_per_pixel) as usize; // just under 4 cm: longer than the bars of a code
    let thin = ((3.0 / point_per_pixel) as usize).max(3);
    let mut out = gray.to_vec();
    // Once horizontally, once vertically; `(i, k)`: k-th pixel in row i.
    for (rows, length, vertical) in [(height, width, false), (width, height, true)] {
        let place = |i: usize, k: usize| if vertical { k * width + i } else { i * width + k };
        let dark = |i: usize, k: usize| gray[place(i, k)] < 160;
        for i in 0..rows {
            let mut from = 0;
            for k in 0..=length {
                if k < length && dark(i, k) {
                    continue;
                }
                if k - from >= long {
                    for m in from..k {
                        // Only where the line is thin; across a code it stays.
                        let up = (1..=thin).take_while(|&d| i >= d && dark(i - d, m)).count();
                        let deep = (1..=thin).take_while(|&d| i + d < rows && dark(i + d, m)).count();
                        if up + deep < thin {
                            out[place(i, m)] = 255;
                        }
                    }
                }
                from = k + 1;
            }
        }
    }
    out
}

pub fn find(gray: &[u8], width: usize, height: usize, point_per_pixel: f32) -> Vec<Code> {
    let gray = &without_lines(gray, width, height, point_per_pixel);
    let mut out: Vec<Code> = Vec::new();
    // First what is close together, then with larger gaps (coarse codes, wide bars). Always all steps: a small code
    // (advertising) must not hide the large one.
    for gap in [1usize, 2, 4, 7] {
        for f in blobs(gray, width, height, gap) {
            if out.iter().any(|c| covered(c, &f, point_per_pixel)) {
                continue;
            }
            let margin = 24;
            let (b, h) = (f.x1 - f.x0, f.y1 - f.y0);
            let (b2, h2) = (b + 2 * margin, h + 2 * margin);
            let mut part = vec![255u8; b2 * h2];
            for y in 0..h {
                let from = (f.y0 + y) * width + f.x0;
                part[(y + margin) * b2 + margin..][..b].copy_from_slice(&gray[from..from + b]);
            }
            if let Some(mut c) = read(part, b2, h2) {
                // Position in the section → position on the page in points.
                (c.x, c.y) = ((c.x + f.x0 as f32 - margin as f32) * point_per_pixel, (c.y + f.y0 as f32 - margin as f32) * point_per_pixel);
                (c.width, c.height) = (c.width * point_per_pixel, c.height * point_per_pixel);
                out.push(c);
            }
        }
    }
    if out.is_empty()
        && let Some(mut c) = read(gray.to_vec(), width, height)
    {
        for v in [&mut c.x, &mut c.y, &mut c.width, &mut c.height] {
            *v *= point_per_pixel;
        }
        out.push(c);
    }
    out.sort_by(|a, b| (b.width * b.height).total_cmp(&(a.width * a.height)));
    // A barcode that is only a piece of another one was read cut off.
    let values: Vec<String> = out.iter().map(|c| c.value.clone()).collect();
    out.retain(|c| !BARS.contains(&c.format) || !values.iter().any(|w| w.len() > c.value.len() && w.contains(&c.value)));
    let mut there = HashSet::new();
    out.retain(|c| there.insert((c.format, c.value.clone())));
    out
}

fn covered(c: &Code, f: &Blob, p: f32) -> bool {
    let (mx, my) = ((f.x0 + f.x1) as f32 / 2.0 * p, (f.y0 + f.y1) as f32 / 2.0 * p);
    mx >= c.x && mx <= c.x + c.width && my >= c.y && my <= c.y + c.height
}

/// Connected areas of cells with dark in them, large enough for a code.
fn blobs(gray: &[u8], width: usize, height: usize, gap: usize) -> Vec<Blob> {
    let (zb, zh) = (width.div_ceil(CELL), height.div_ceil(CELL));
    let mut dark = vec![false; zb * zh];
    for (y, row) in gray.chunks_exact(width).enumerate() {
        for (x, &g) in row.iter().enumerate() {
            if g < 128 {
                dark[y / CELL * zb + x / CELL] = true;
            }
        }
    }
    let mut out = Vec::new();
    let mut opened = Vec::new();
    for i in 0..dark.len() {
        if !dark[i] {
            continue;
        }
        dark[i] = false;
        opened.push(i);
        let (mut x0, mut y0, mut x1, mut y1, mut num) = (zb, zh, 0, 0, 0usize);
        while let Some(j) = opened.pop() {
            let (x, y) = (j % zb, j / zb);
            (x0, y0, x1, y1, num) = (x0.min(x), y0.min(y), x1.max(x), y1.max(y), num + 1);
            for ny in y.saturating_sub(gap)..=(y + gap).min(zh - 1) {
                for nx in x.saturating_sub(gap)..=(x + gap).min(zb - 1) {
                    if dark[ny * zb + nx] {
                        dark[ny * zb + nx] = false;
                        opened.push(ny * zb + nx);
                    }
                }
            }
        }
        let (b, h) = (x1 - x0 + 1, y1 - y0 + 1);
        // Codes fill their rectangle; frames and lines do not. Nothing smaller than about 7 mm is one.
        if b.min(h) >= 6 && b.max(h) >= 9 && num * 10 >= b * h * 3 {
            out.push(Blob { x0: x0 * CELL, y0: y0 * CELL, x1: ((x1 + 1) * CELL).min(width), y1: ((y1 + 1) * CELL).min(height) });
        }
    }
    out.sort_by_key(|f| std::cmp::Reverse((f.x1 - f.x0) * (f.y1 - f.y0)));
    out.truncate(MAX_BLOBS);
    out
}

/// How far the pattern of the line from `a` to `b` repeats across it, in pixels. Bars run over the whole height of the
/// code; letters in which the reader happens to see a code do not.
fn bar_height(gray: &[u8], width: usize, height: usize, a: (f32, f32), b: (f32, f32)) -> f32 {
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    let long = dx.hypot(dy).max(1.0);
    let landscape = (-dy / long, dx / long);
    let n = long as usize;
    let line = |since: f32| -> Vec<bool> {
        (0..n)
            .map(|i| {
                let t = i as f32 / n as f32;
                let (x, y) = (a.0 + dx * t + landscape.0 * since, a.1 + dy * t + landscape.1 * since);
                x >= 0.0 && y >= 0.0 && (x as usize) < width && (y as usize) < height && gray[y as usize * width + x as usize] < 128
            })
            .collect()
    };
    let center = line(0.0);
    let equal = |since: f32| line(since).iter().zip(&center).filter(|(p, q)| p == q).count() * 100 >= n * 88;
    let far = |r: f32| (1..400).take_while(|&k| equal(k as f32 * 2.0 * r)).count() as f32 * 2.0;
    far(1.0) + far(-1.0)
}

fn read(gray: Vec<u8>, width: usize, height: usize) -> Option<Code> {
    let mut like = DecodeHints { TryHarder: Some(true), PossibleFormats: Some(FORMATS.iter().map(|(f, _)| *f).collect()), ..Default::default() };
    let r = rxing::helpers::detect_in_luma_with_hints(gray.clone(), width as u32, height as u32, None, &mut like).ok()?;
    let format = FORMATS.iter().find(|(f, _)| f == r.getBarcodeFormat())?.1;
    let (value, latin1) = content(&r);
    if value.is_empty() || (WEAK.contains(&format) && value.chars().count() < 6) {
        return None;
    }
    let p: Vec<(f32, f32)> = r.getPoints().iter().map(|p| (p.x, p.y)).collect();
    let frame = |w: fn(&(f32, f32)) -> f32| p.iter().map(w).fold((f32::MAX, f32::MIN), |(u, o), v| (u.min(v), o.max(v)));
    let (mut x, mut y, mut b, mut h) = (0.0, 0.0, width as f32, height as f32);
    if p.len() >= 2 {
        let ((x0, x1), (y0, y1)) = (frame(|p| p.0), frame(|p| p.1));
        (x, y, b, h) = (x0, y0, x1 - x0, y1 - y0);
        if BARS.contains(&format) {
            let bars = bar_height(&gray, width, height, p[0], p[1]);
            if bars < (b.max(h) * 0.08).max(18.0) {
                return None;
            }
            // The line becomes the area of the bars.
            if b >= h { (y, h) = (y - bars / 2.0, h + bars) } else { (x, b) = (x - bars / 2.0, b + bars) }
        }
    }
    Some(Code { format, value, latin1, x, y, width: b, height: h })
}

/// Text and whether it means one byte per character. The code is to be drawn anew later with exactly the same bytes; so
/// what counts is what is really in it, not which language the reader guesses.
fn content(r: &RXingResult) -> (String, bool) {
    let text = r.getText();
    if text.is_ascii() {
        return (text.to_owned(), false);
    }
    if let Some(RXingResultMetadataValue::ByteSegments(parts)) = r.getRXingResultMetadata().get(&RXingResultMetadataType::BYTE_SEGMENTS) {
        let bytes = parts.concat();
        // Does the code consist only of this one piece?
        if parts.len() == 1 && bytes.len() >= text.chars().count() {
            return match String::from_utf8(bytes) {
                Ok(t) => (t, false),
                Err(e) => (e.into_bytes().iter().map(|&b| b as char).collect(), true),
            };
        }
    }
    (text.to_owned(), text.chars().all(|c| (c as u32) < 256))
}
