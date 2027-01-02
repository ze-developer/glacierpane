//! Text of a page as lines with position and font size.

use hayro::hayro_interpret::font::{Glyph, GlyphRun};
use hayro::hayro_interpret::hayro_syntax::page::Page;
use hayro::hayro_interpret::util::TransformExt;
use hayro::hayro_interpret::{BlendMode, ClipPath, Context, Device, DrawMode, DrawProps, Image, ImageDrawProps, InterpreterCache, InterpreterSettings, SoftMask, interpret_page};
use hayro::kurbo::{BezPath, Point, Rect};

/// Connected text of a line. Position in points from the top left, `y` is the baseline.
#[derive(Debug, Clone, PartialEq)]
pub struct Row {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    /// Font size in points.
    pub size: f64,
}

struct Char {
    text: String,
    x: f64,
    end: f64,
    y: f64,
    size: f64,
}

#[derive(Default)]
struct Collector {
    char: Vec<Char>,
}

impl<'a> Device<'a> for Collector {
    fn draw_path(&mut self, _: &BezPath, _: DrawProps<'a>, _: &DrawMode) {}
    fn push_clip_path(&mut self, _: &ClipPath) {}
    fn push_transparency_group(&mut self, _: f32, _: Option<SoftMask<'a>>, _: BlendMode, _: bool, _: bool) {}
    fn draw_image(&mut self, _: Image<'a, '_>, _: ImageDrawProps<'a>) {}
    fn pop_clip(&mut self) {}
    fn pop_transparency_group(&mut self) {}

    fn draw_glyph_run(&mut self, run: &GlyphRun<'_, 'a>, props: DrawProps<'a>, _: &DrawMode) {
        for z in run.glyphs() {
            let Some(text) = z.as_unicode() else { continue };
            let text = match text {
                hayro::hayro_interpret::hayro_cmap::BfString::Char(c) => c.to_string(),
                hayro::hayro_interpret::hayro_cmap::BfString::String(s) => s,
            };
            // Outlines are in thousandths of the font size.
            let t = props.transform * z.transform();
            let width = match &**z {
                Glyph::Outline(g) => g.advance_width(),
                Glyph::Type3(g) => g.advance_width(),
            };
            let (p, e, h) = (t * Point::ZERO, t * Point::new(width.unwrap_or(500.0) as f64, 0.0), t * Point::new(0.0, 1000.0));
            // Rotated text (small print in the margin, a watermark slanted across) belongs to no line.
            if (e.y - p.y).abs() > (e.x - p.x).abs() * 0.1 || e.x < p.x || self.char.len() > 200_000 {
                continue;
            }
            self.char.push(Char { text, x: p.x, end: e.x, y: p.y, size: (h - p).hypot() });
        }
    }
}

pub fn read(page: &Page<'_>) -> Vec<Row> {
    let (b, h) = page.render_dimensions();
    let storage = InterpreterCache::new();
    let mut ctx = Context::new(page.initial_transform(true).to_kurbo(), Rect::new(0.0, 0.0, b as f64, h as f64), &storage, page.xref(), InterpreterSettings::default());
    let mut s = Collector::default();
    interpret_page(page, &mut ctx, &mut s);
    rows(s.char)
}

fn rows(mut char: Vec<Char>) -> Vec<Row> {
    char.retain(|z| z.x.is_finite() && z.y.is_finite() && z.size > 0.5);
    char.sort_by(|a, b| a.y.total_cmp(&b.y));
    // Same baseline (up to a third of the font size) = same line.
    let mut rows: Vec<Vec<Char>> = Vec::new();
    for z in char {
        match rows.last_mut() {
            Some(r) if z.y - r[0].y <= z.size.min(r[0].size) * 0.35 => r.push(z),
            _ => rows.push(vec![z]),
        }
    }
    let mut out = Vec::new();
    for mut r in rows {
        r.sort_by(|a, b| a.x.total_cmp(&b.x));
        let mut now: Option<(Row, f64, f64)> = None; // line, end, x of the last character
        for z in r {
            if let Some((row, end, last)) = &mut now {
                let gap = z.x - *end;
                let em = z.size.max(row.size);
                if gap <= em * 1.5 && z.size.min(row.size) > em * 0.45 {
                    // Bold by setting twice: the same character almost at the same place.
                    if (z.x - *last).abs() < em * 0.08 && row.text.ends_with(&z.text) {
                        continue;
                    }
                    if gap > em * 0.17 && !row.text.ends_with(' ') {
                        row.text.push(' ');
                    }
                    row.text += &z.text;
                    row.size = em;
                    *end = end.max(z.end);
                    *last = z.x;
                    row.width = *end - row.x;
                    continue;
                }
                out.push(now.take().unwrap().0);
            }
            now = Some((Row { x: z.x, y: z.y, width: z.end - z.x, size: z.size, text: z.text }, z.end, z.x));
        }
        out.extend(now.map(|j| j.0));
    }
    for z in &mut out {
        z.text = z.text.split(|c: char| c.is_whitespace() || c.is_control()).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    }
    out.retain(|z| !z.text.is_empty());
    out
}
