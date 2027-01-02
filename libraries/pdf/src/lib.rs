//! Read PDF (D-062): draw pages, text with its position, find barcodes in pages.
//! Everything in Rust, so that it runs the same on every system, also in an Android app.

pub mod codes;
pub mod program;
mod text;

use hayro::hayro_interpret::InterpreterSettings;
use hayro::hayro_syntax::{LoadPdfError, Pdf};
use hayro::vello_cpu::Pixmap;
use hayro::vello_cpu::color::palette::css::WHITE;
use hayro::{PixmapSettings, RenderCache, RenderSettings, render};

pub use text::Row;

/// The program draws nothing larger (pixels per side of the image).
const MAX_PIXEL: f32 = 6000.0;

pub struct Document {
    pdf: Pdf,
}

impl Document {
    /// Errors: “password” (encrypted) or “invalid” (not a readable PDF).
    pub fn open(data: Vec<u8>) -> Result<Self, &'static str> {
        let pdf = Pdf::new(data).map_err(|e| match e {
            LoadPdfError::Decryption(_) => "password",
            _ => "invalid",
        })?;
        if pdf.pages().is_empty() { Err("invalid") } else { Ok(Self { pdf }) }
    }

    /// Width and height of the pages in points (1/72 inch), rotated as one sees them.
    pub fn pages(&self) -> Vec<(f32, f32)> {
        self.pdf.pages().iter().map(|s| s.render_dimensions()).collect()
    }

    pub fn text(&self, page: usize) -> Vec<Row> {
        self.pdf.pages().get(page).map(text::read).unwrap_or_default()
    }

    /// Page on white; `width` in pixels.
    pub fn draw(&self, page: usize, width: f32) -> Option<Pixmap> {
        let s = self.pdf.pages().get(page)?;
        let (b, h) = s.render_dimensions();
        if !(b >= 1.0 && h >= 1.0) {
            return None;
        }
        let scale = (width.max(16.0) / b).min(MAX_PIXEL / b).min(MAX_PIXEL / h);
        let dims = PixmapSettings { x_scale: scale, y_scale: scale, bg_color: WHITE };
        Some(render(s, &RenderCache::new(), &InterpreterSettings::default(), &RenderSettings::default(), &dims))
    }

    /// Codes of a page, the largest first.
    pub fn codes(&self, page: usize) -> Vec<codes::Code> {
        let Some(&(b, _)) = self.pages().get(page) else { return Vec::new() };
        // First in the usual print resolution; if there is nothing, finer (small codes, dense patterns).
        for dpi in [200.0, 350.0] {
            let Some(image) = self.draw(page, b * dpi / 72.0) else { continue };
            let gray: Vec<u8> = image.data_as_u8_slice().chunks_exact(4).map(|p| ((p[0] as u32 * 299 + p[1] as u32 * 587 + p[2] as u32 * 114) / 1000) as u8).collect();
            let found = codes::find(&gray, image.width() as usize, image.height() as usize, b / image.width() as f32);
            if !found.is_empty() {
                return found;
            }
        }
        Vec::new()
    }
}
