//! QR codes for the pairing link, as modules, one SVG path, an SVG and text for a terminal. It follows
//! `mobile/link-host/qr.mjs`, which draws them with a vendored generator: the text is always put in
//! byte mode, in the smallest version that holds it, so the same text gives the same modules.

use bk_base::{Error, Result};
use qrcode::{
    EcLevel,
    bits::Bits,
    canvas::{Canvas, MaskPattern},
    ec,
    types::{Color, Version},
};

/// The modules of a QR code, `size` by `size`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Modules {
    pub size: usize,
    modules: Vec<bool>,
}

impl Modules {
    /// Whether the module at `row`, `column` is dark; one outside the code is light.
    pub fn dark(&self, row: i64, column: i64) -> bool {
        let inside = |at: i64| (0..self.size as i64).contains(&at);
        inside(row) && inside(column) && self.modules[row as usize * self.size + column as usize]
    }
}

fn level_of(level: &str) -> Result<EcLevel> {
    match level {
        "L" => Ok(EcLevel::L),
        "M" => Ok(EcLevel::M),
        "Q" => Ok(EcLevel::Q),
        "H" => Ok(EcLevel::H),
        // The generator looks the level up in a table and stops at the first version it can't read.
        _ => Err(Error::new("bad rs block @ typeNumber:1/errorCorrectionLevel:undefined")),
    }
}

/// The mask patterns in the order of their numbers.
const MASKS: [MaskPattern; 8] = [
    MaskPattern::Checkerboard,
    MaskPattern::HorizontalLines,
    MaskPattern::VerticalLines,
    MaskPattern::DiagonalLines,
    MaskPattern::LargeCheckerboard,
    MaskPattern::Fields,
    MaskPattern::Diamonds,
    MaskPattern::Meadow,
];

/// The penalty the vendored generator gives a mask. It is its own rule, not the standard's, so the mask it
/// picks (and with it every module) can differ from other generators': the same-colored neighbours of
/// each module, 2 by 2 blocks, 1:1:3:1:1 runs and the balance of dark and light. The generator scores a
/// code whose format and version information are still blank, so these cells are cleared first.
fn lost_points(canvas: &Canvas, version: Version) -> f64 {
    let n = version.width() as usize;
    let mut grid: Vec<Vec<bool>> = (0..n).map(|row| (0..n).map(|column| canvas.get(column as i16, row as i16).is_dark()).collect()).collect();
    for i in 0..15 {
        grid[if i < 6 {
            i
        } else if i < 8 {
            i + 1
        } else {
            n - 15 + i
        }][8] = false;
        grid[8][if i < 8 {
            n - i - 1
        } else if i < 9 {
            7
        } else {
            15 - i - 1
        }] = false;
    }
    grid[n - 8][8] = false;
    if n >= 45 {
        for i in 0..18 {
            grid[i / 3][i % 3 + n - 11] = false;
            grid[i % 3 + n - 11][i / 3] = false;
        }
    }
    let dark = |row: usize, column: usize| grid[row][column];
    let mut lost = 0.0;
    for row in 0..n {
        for column in 0..n {
            let mut same = 0;
            for r in row.saturating_sub(1)..=(row + 1).min(n - 1) {
                for c in column.saturating_sub(1)..=(column + 1).min(n - 1) {
                    if (r, c) != (row, column) && dark(r, c) == dark(row, column) {
                        same += 1;
                    }
                }
            }
            if same > 5 {
                lost += (3 + same - 5) as f64;
            }
        }
    }
    for row in 0..n - 1 {
        for column in 0..n - 1 {
            let count = [dark(row, column), dark(row + 1, column), dark(row, column + 1), dark(row + 1, column + 1)].iter().filter(|d| **d).count();
            if count == 0 || count == 4 {
                lost += 3.0;
            }
        }
    }
    let finder = |at: &dyn Fn(usize) -> bool| at(0) && !at(1) && at(2) && at(3) && at(4) && !at(5) && at(6);
    for row in 0..n {
        for column in 0..n.saturating_sub(6) {
            if finder(&|k| dark(row, column + k)) {
                lost += 40.0;
            }
        }
    }
    for column in 0..n {
        for row in 0..n.saturating_sub(6) {
            if finder(&|k| dark(row + k, column)) {
                lost += 40.0;
            }
        }
    }
    let darks = grid.iter().flatten().filter(|d| **d).count() as f64;
    let side = n as f64;
    lost + ((100.0 * darks / side / side - 50.0).abs() / 5.0) * 10.0
}

/// The modules of a QR code (`qrModules`): `level` is "L", "M", "Q" or "H"; anything else is refused as the generator does.
/// The text is put in byte mode, one byte for each UTF-16 unit with its upper half cut off, as the vendored
/// generator does, in the smallest version that holds it.
pub fn qr_modules(text: &str, level: &str) -> Result<Modules> {
    let level = level_of(level)?;
    let data: Vec<u8> = text.encode_utf16().map(|unit| (unit & 0xff) as u8).collect();
    for number in 1..=40 {
        let version = Version::Normal(number);
        let mut bits = Bits::new(version);
        if bits.push_byte_data(&data).is_err() || bits.push_terminator(level).is_err() {
            continue;
        }
        let (words, checks) = ec::construct_codewords(&bits.into_bytes(), version, level).map_err(|_| Error::new("That text is too long for a QR code."))?;
        let mut canvas = Canvas::new(version, level);
        canvas.draw_all_functional_patterns();
        canvas.draw_data(&words, &checks);
        let mut best: Option<(f64, Canvas)> = None;
        for mask in MASKS {
            let mut masked = canvas.clone();
            masked.apply_mask(mask);
            let lost = lost_points(&masked, version);
            if best.as_ref().is_none_or(|(least, _)| *least > lost) {
                best = Some((lost, masked));
            }
        }
        let Some((_, chosen)) = best else { break };
        let size = version.width() as usize;
        return Ok(Modules { size, modules: chosen.into_colors().into_iter().map(|color| color == Color::Dark).collect() });
    }
    Err(Error::new("That text is too long for a QR code."))
}

/// Each run of dark modules as `M<x> <y>h<run>v1h-<run>z`, moved in by the quiet zone.
fn runs(modules: &Modules, margin: usize) -> String {
    let mut path = String::new();
    for row in 0..modules.size {
        let mut column = 0;
        while column < modules.size {
            if !modules.dark(row as i64, column as i64) {
                column += 1;
                continue;
            }
            let mut run = 1;
            while column + run < modules.size && modules.dark(row as i64, (column + run) as i64) {
                run += 1;
            }
            path.push_str(&format!("M{} {}h{run}v1h-{run}z", column + margin, row + margin));
            column += run;
        }
    }
    path
}

/// The code as one SVG path in a square of `size` units (quiet zone included), for a page that draws its
/// own `<svg>`: `(size, d)` (`qrPath`). The JavaScript's default `margin` is 3.
pub fn qr_path(text: &str, margin: usize, level: &str) -> Result<(usize, String)> {
    let modules = qr_modules(text, level)?;
    Ok((modules.size + margin * 2, runs(&modules, margin)))
}

/// An SVG of the code with a quiet zone around it (`qrSvg`). Colors are plain so it prints on any page.
pub fn qr_svg(text: &str, margin: usize, dark: &str, light: &str, level: &str) -> Result<String> {
    let modules = qr_modules(text, level)?;
    let full = modules.size + margin * 2;
    let path = runs(&modules, margin);
    Ok(format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {full} {full}\" shape-rendering=\"crispEdges\"><rect width=\"{full}\" height=\"{full}\" fill=\"{light}\"/><path d=\"{path}\" fill=\"{dark}\"/></svg>"
    ))
}

/// The code as text for a terminal: two modules per line of half blocks, dark on light (`qrText`).
pub fn qr_text(text: &str, level: &str) -> Result<String> {
    let modules = qr_modules(text, level)?;
    let size = modules.size as i64;
    let mut lines = Vec::new();
    let mut row = -2;
    while row < size + 2 {
        let mut line = String::new();
        for column in -2..size + 2 {
            let (top, bottom) = (modules.dark(row, column), modules.dark(row + 1, column));
            line.push(match (top, bottom) {
                (true, true) => ' ',
                (true, false) => '▄',
                (false, true) => '▀',
                (false, false) => '█',
            });
        }
        lines.push(line);
        row += 2;
    }
    Ok(lines.join("\n"))
}
