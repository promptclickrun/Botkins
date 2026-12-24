//! A pairing code as text for a terminal (`qrText` of `link/qr.mjs`): two modules per line of half
//! blocks, light drawn as the filled part, with two modules of quiet zone round it.
//!
//! The JavaScript host writes the whole text as one run of bytes and takes the smallest version that
//! holds it. This does the same, and picks the mask the way its generator scores them (which is not
//! quite the way the standard does), so that the same text is drawn the same way.

use qrcode::{
    Color, EcLevel, Version,
    bits::Bits,
    canvas::{Canvas, MaskPattern},
    ec,
};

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

/// The modules of a drawn code, row by row, and the width of a side.
struct Grid {
    width: usize,
    dark: Vec<bool>,
}

impl Grid {
    fn at(&self, row: usize, column: usize) -> bool {
        self.dark[row * self.width + column]
    }

    /// `getLostPoint` of the generator: the same four rules, summed the same way.
    fn lost_points(&self) -> f64 {
        let width = self.width;
        let mut lost = 0.0;
        for row in 0..width {
            for column in 0..width {
                let mut same = 0;
                for near_row in row.saturating_sub(1)..=(row + 1).min(width - 1) {
                    for near_column in column.saturating_sub(1)..=(column + 1).min(width - 1) {
                        if (near_row, near_column) != (row, column) && self.at(near_row, near_column) == self.at(row, column) {
                            same += 1;
                        }
                    }
                }
                if same > 5 {
                    lost += f64::from(3 + same - 5);
                }
            }
        }
        for row in 0..width - 1 {
            for column in 0..width - 1 {
                let count = [self.at(row, column), self.at(row + 1, column), self.at(row, column + 1), self.at(row + 1, column + 1)]
                    .iter()
                    .filter(|dark| **dark)
                    .count();
                if count == 0 || count == 4 {
                    lost += 3.0;
                }
            }
        }
        let finder = |look: &dyn Fn(usize) -> bool| look(0) && !look(1) && look(2) && look(3) && look(4) && !look(5) && look(6);
        for row in 0..width {
            for column in 0..width - 6 {
                if finder(&|n| self.at(row, column + n)) {
                    lost += 40.0;
                }
            }
        }
        for column in 0..width {
            for row in 0..width - 6 {
                if finder(&|n| self.at(row + n, column)) {
                    lost += 40.0;
                }
            }
        }
        let dark = self.dark.iter().filter(|dark| **dark).count() as f64;
        let side = width as f64;
        lost + ((100.0 * dark / side / side - 50.0).abs() / 5.0) * 10.0
    }
}

/// The places of the format bits, of the version bits (from version 7) and of the fixed dark module.
fn described(width: usize, number: i16) -> Vec<(usize, usize)> {
    let mut places = vec![(width - 8, 8)];
    for n in (0..9).filter(|n| *n != 6) {
        places.push((8, n));
        places.push((n, 8));
    }
    for n in 1..=8 {
        places.push((8, width - n));
    }
    for n in 1..=7 {
        places.push((width - n, 8));
    }
    if number >= 7 {
        for row in 0..6 {
            for step in 0..3 {
                places.push((row, width - 11 + step));
                places.push((width - 11 + step, row));
            }
        }
    }
    places
}

/// The modules of the smallest version that holds `text`, with the mask the generator would choose.
fn encode(text: &str) -> Option<Grid> {
    let level = EcLevel::L;
    (1..=39).find_map(|number| {
        let version = Version::Normal(number);
        let mut bits = Bits::new(version);
        bits.push_byte_data(text.as_bytes()).ok()?;
        bits.push_terminator(level).ok()?;
        let (data, correction) = ec::construct_codewords(&bits.into_bytes(), version, level).ok()?;
        let mut canvas = Canvas::new(version, level);
        canvas.draw_all_functional_patterns();
        canvas.draw_data(&data, &correction);
        let width = version.width() as usize;
        let mut best: Option<(f64, Grid)> = None;
        for mask in MASKS {
            let mut drawn = canvas.clone();
            drawn.apply_mask(mask);
            let grid = Grid { width, dark: drawn.into_colors().into_iter().map(|color| color == Color::Dark).collect() };
            // While it scores a mask the generator leaves what only describes the code (the format and
            // version bits, and the fixed dark module) light.
            let mut scored = Grid { width, dark: grid.dark.clone() };
            for (row, column) in described(width, number) {
                scored.dark[row * width + column] = false;
            }
            let lost = scored.lost_points();
            if best.as_ref().is_none_or(|(least, _)| *least > lost) {
                best = Some((lost, grid));
            }
        }
        best.map(|(_, grid)| grid)
    })
}

/// The QR code of `text`, or the text itself when it won't fit in one.
pub fn qr_text(text: &str) -> String {
    let Some(grid) = encode(text) else {
        return text.to_owned();
    };
    let size = grid.width as i64;
    let dark = |row: i64, column: i64| row >= 0 && row < size && column >= 0 && column < size && grid.at(row as usize, column as usize);
    let mut lines = Vec::new();
    let mut row = -2;
    while row < size + 2 {
        let mut line = String::new();
        for column in -2..size + 2 {
            let (top, bottom) = (dark(row, column), dark(row + 1, column));
            line.push(match (top, bottom) {
                (true, true) => ' ',
                (true, false) => '\u{2584}',
                (false, true) => '\u{2580}',
                (false, false) => '\u{2588}',
            });
        }
        lines.push(line);
        row += 2;
    }
    lines.join("\n")
}
