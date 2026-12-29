//! Conversions with the codecs of Windows, checked pixel by pixel against pictures that are built here.

use std::io::Read;

use flate2::read::ZlibDecoder;
use metaforge_desktop::convert::WindowsCodecs;
use metaforge_engine::writer::Convert;

const LONG: u16 = 4;
const SHORT: u16 = 3;
const UNDEFINED: u16 = 7;

struct Page<'a> {
    size: (u32, u32),
    bits: u16,
    /// 2 is RGB, 5 is CMYK.
    colors: u16,
    pixels: &'a [u8],
    orientation: u16,
    profile: &'a [u8],
}
impl Default for Page<'_> {
    fn default() -> Self {
        Page { size: (3, 2), bits: 8, colors: 2, pixels: &[], orientation: 1, profile: &[] }
    }
}
/// An uncompressed little-endian TIFF.
fn tiff(pages: &[Page]) -> Vec<u8> {
    let mut out = b"II\x2a\0\0\0\0\0".to_vec();
    let mut link = 4;
    for page in pages {
        let samples: u16 = if page.colors == 5 { 4 } else { 3 };
        let place = |out: &mut Vec<u8>, data: &[u8]| {
            let at = out.len() as u32;
            out.extend(data);
            out.resize(out.len().next_multiple_of(2), 0);
            at
        };
        let pixels = place(&mut out, page.pixels);
        let bits = place(&mut out, &page.bits.to_le_bytes().repeat(samples.into()));
        let profile = place(&mut out, page.profile);
        let mut entries: Vec<(u16, u16, u32, u32)> = vec![
            (256, LONG, 1, page.size.0),
            (257, LONG, 1, page.size.1),
            (258, SHORT, samples.into(), bits),
            (259, SHORT, 1, 1),
            (262, SHORT, 1, page.colors.into()),
            (273, LONG, 1, pixels),
            (274, SHORT, 1, page.orientation.into()),
            (277, SHORT, 1, samples.into()),
            (278, LONG, 1, page.size.1),
            (279, LONG, 1, page.pixels.len() as u32),
        ];
        if !page.profile.is_empty() {
            entries.push((34675, UNDEFINED, page.profile.len() as u32, profile));
        }
        let at = out.len() as u32;
        out[link..link + 4].copy_from_slice(&at.to_le_bytes());
        out.extend((entries.len() as u16).to_le_bytes());
        for (tag, kind, count, value) in entries {
            out.extend([tag.to_le_bytes(), kind.to_le_bytes()].concat());
            out.extend([count.to_le_bytes(), value.to_le_bytes()].concat());
        }
        link = out.len();
        out.extend([0; 4]);
    }
    out
}

struct Png {
    size: (u32, u32),
    depth: u8,
    pixels: Vec<Vec<u8>>,
    chunks: Vec<String>,
}
fn decode(png: &[u8]) -> Png {
    assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
    let number = |at: usize| u32::from_be_bytes(png[at..at + 4].try_into().unwrap());
    let (mut at, mut data, mut chunks) = (8, Vec::new(), Vec::new());
    while at < png.len() {
        let (size, kind) = (number(at) as usize, &png[at + 4..at + 8]);
        chunks.push(String::from_utf8_lossy(kind).into_owned());
        if kind == b"IDAT" {
            data.extend(&png[at + 8..at + 8 + size]);
        }
        at += size + 12;
    }
    let (size, depth, color) = ((number(16), number(20)), png[24], png[25]);
    let step = (if color == 6 { 4 } else { 3 }) * usize::from(depth) / 8;
    assert!(matches!(color, 2 | 6), "colour type {color}");
    let mut raw = Vec::new();
    ZlibDecoder::new(&data[..]).read_to_end(&mut raw).unwrap();
    let width = size.0 as usize * step;
    let mut rows: Vec<Vec<u8>> = vec![vec![0; width]];
    for line in raw.chunks(width + 1) {
        let above = rows.last().unwrap().clone();
        let mut row = line[1..].to_vec();
        for i in 0..width {
            let (left, up, corner) = (if i >= step { row[i - step] } else { 0 }, above[i], if i >= step { above[i - step] } else { 0 });
            let paeth = || {
                let guess = i32::from(left) + i32::from(up) - i32::from(corner);
                let [a, b, c] = [left, up, corner].map(|value| (guess - i32::from(value)).abs());
                if a <= b && a <= c { left } else if b <= c { up } else { corner }
            };
            let add = match line[0] {
                0 => 0,
                1 => left,
                2 => up,
                3 => ((u16::from(left) + u16::from(up)) / 2) as u8,
                _ => paeth(),
            };
            row[i] = row[i].wrapping_add(add);
        }
        rows.push(row);
    }
    let colors = 3 * usize::from(depth) / 8;
    let pixels = rows[1..].iter().flat_map(|row| row.chunks(step).map(|pixel| pixel[..colors].to_vec())).collect();
    Png { size, depth, pixels, chunks }
}
fn convert(image: &[u8]) -> Result<Vec<u8>, String> {
    WindowsCodecs.to_png(image)
}

#[test]
fn a_turned_tiff_looks_the_way_its_orientation_says() {
    let (width, height) = (3, 2);
    let pixels: Vec<u8> = (0..width * height).flat_map(|index| [index as u8 * 40, 7, 200 - index as u8 * 30]).collect();
    for orientation in 1..=8 {
        let found = decode(&convert(&tiff(&[Page { pixels: &pixels, orientation, ..Page::default() }])).unwrap());
        let turned = orientation > 4;
        let size = if turned { (height, width) } else { (width, height) };
        assert_eq!(found.size, (size.0 as u32, size.1 as u32), "orientation {orientation}");
        for (index, pixel) in found.pixels.iter().enumerate() {
            let (x, y) = (index % size.0, index / size.0);
            let (from_x, from_y) = match orientation {
                1 => (x, y),
                2 => (width - 1 - x, y),
                3 => (width - 1 - x, height - 1 - y),
                4 => (x, height - 1 - y),
                5 => (y, x),
                6 => (y, height - 1 - x),
                7 => (width - 1 - y, height - 1 - x),
                _ => (width - 1 - y, x),
            };
            let at = (from_y * width + from_x) * 3;
            assert_eq!(pixel[..], pixels[at..at + 3], "orientation {orientation}, pixel {x},{y}");
        }
    }
}

#[test]
fn sixteen_bit_pictures_keep_their_depth() {
    let samples: Vec<u16> = (0..18).map(|index| index * 3001 + 17).collect();
    let pixels: Vec<u8> = samples.iter().flat_map(|sample| sample.to_le_bytes()).collect();
    let found = decode(&convert(&tiff(&[Page { bits: 16, pixels: &pixels, ..Page::default() }])).unwrap());
    assert_eq!(found.depth, 16);
    assert_eq!(found.pixels.concat(), samples.iter().flat_map(|sample| sample.to_be_bytes()).collect::<Vec<_>>());
}

/// The smallest profile that Windows accepts: sRGB primaries with a plain gamma curve.
fn profile() -> Vec<u8> {
    let fixed = |value: f64| ((value * 65536.0).round() as i32).to_be_bytes();
    let xyz = |x, y, z| [b"XYZ \0\0\0\0".to_vec(), fixed(x).to_vec(), fixed(y).to_vec(), fixed(z).to_vec()].concat();
    let curve = [b"curv\0\0\0\0\0\0\0\x01".to_vec(), vec![2, 0x33, 0, 0]].concat();
    let text = [b"desc\0\0\0\0\0\0\0\x05Test\0".to_vec(), vec![0; 79]].concat();
    let tags: Vec<(&[u8; 4], Vec<u8>)> = vec![
        (b"desc", text),
        (b"cprt", b"text\0\0\0\0none\0\0\0\0".to_vec()),
        (b"wtpt", xyz(0.9642, 1.0, 0.8249)),
        (b"rXYZ", xyz(0.4361, 0.2225, 0.0139)),
        (b"gXYZ", xyz(0.3851, 0.7169, 0.0971)),
        (b"bXYZ", xyz(0.1431, 0.0606, 0.7141)),
        (b"rTRC", curve.clone()),
        (b"gTRC", curve.clone()),
        (b"bTRC", curve),
    ];
    let mut table = (tags.len() as u32).to_be_bytes().to_vec();
    let (mut data, start) = (Vec::new(), 128 + 4 + tags.len() * 12);
    for (name, value) in tags {
        table.extend(name);
        table.extend(((start + data.len()) as u32).to_be_bytes());
        table.extend((value.len() as u32).to_be_bytes());
        data.extend(value);
        data.resize(data.len().next_multiple_of(4), 0);
    }
    let mut header = vec![0; 128];
    header[..4].copy_from_slice(&((start + data.len()) as u32).to_be_bytes());
    header[8..24].copy_from_slice(b"\x02\x10\0\0mntrRGB XYZ ");
    header[36..40].copy_from_slice(b"acsp");
    [(68, 0.9642), (72, 1.0), (76, 0.8249)].into_iter().for_each(|(at, value): (usize, f64)| header[at..at + 4].copy_from_slice(&fixed(value)));
    [header, table, data].concat()
}
#[test]
fn a_colour_profile_is_kept_so_colours_stay_the_same() {
    let pixels = [120; 18];
    let found = decode(&convert(&tiff(&[Page { pixels: &pixels, profile: &profile(), ..Page::default() }])).unwrap());
    assert!(found.chunks.iter().any(|name| name == "iCCP"), "{:?}", found.chunks);
    assert_eq!(found.pixels.concat(), pixels);
    let plain = decode(&convert(&tiff(&[Page { pixels: &pixels, ..Page::default() }])).unwrap());
    assert!(!plain.chunks.iter().any(|name| name == "iCCP"), "{:?}", plain.chunks);
}

#[test]
fn print_colours_become_screen_colours() {
    let pixels = [[0, 0, 0, 0], [0, 0, 0, 255], [255, 0, 0, 0]].concat().repeat(2);
    let found = decode(&convert(&tiff(&[Page { colors: 5, pixels: &pixels, ..Page::default() }])).unwrap());
    let [white, black, cyan] = [0, 1, 2].map(|index| &found.pixels[index]);
    assert!(white.iter().all(|value| *value > 245), "{white:?}");
    assert!(black.iter().all(|value| *value < 60), "{black:?}");
    assert!(cyan[0] < 80 && cyan[2] > 150, "{cyan:?}");
}

#[test]
fn pages_are_never_lost_silently_and_damage_is_explained() {
    let pixels = [9; 18];
    let page = || Page { pixels: &pixels, ..Page::default() };
    assert!(convert(&tiff(&[page(), page()])).unwrap_err().contains("several pages"));
    assert!(convert(&tiff(&[page()])[..20]).unwrap_err().contains("may be damaged"));
    assert!(convert(b"not a picture").is_err());
    let huge = Page { size: (20_000, 6_000), pixels: &pixels, ..Page::default() };
    assert!(convert(&tiff(&[huge])).unwrap_err().contains("100 megapixels"));
}

#[test]
fn avif_pictures_can_be_converted_when_the_codec_is_installed() {
    let image = std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/../tests/fixtures/image.avif")).unwrap();
    match convert(&image) {
        Ok(png) => assert_eq!(decode(&png).size, (32, 24)),
        Err(message) => assert!(message.contains("AV1 Video Extension"), "{message}"),
    }
}
