//! MetaForge's native engine: finds and removes image metadata without decoding the image.
//!
//! It follows the web engine in src/lib rule by rule. Both must find the same things and write the same files, which
//! `tests/engine-parity.cjs` checks.

pub mod batch;
pub mod cleaner;
pub mod container;
mod exif_read;
mod heif;
pub mod jpeg;
mod pattern;
pub mod privacy;
pub mod provenance;
pub mod reader;
mod tables;
pub mod text;
pub mod tiff;
pub mod value;
pub mod writer;
mod xmp;
pub mod zip;
