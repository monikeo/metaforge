//! Turns HEIC, AVIF and TIFF pictures into PNG files with the image codecs that are part of Windows or its Store.

use std::ptr::null;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, PoisonError};

use metaforge_engine::container::Format;
use metaforge_engine::writer::Convert;
use windows::Win32::Foundation::WINCODEC_ERR_COMPONENTNOTFOUND;
use windows::Win32::Graphics::Imaging::*;
use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize, IStream, STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET};
use windows::Win32::System::Variant::VT_UI2;
use windows::Win32::UI::Shell::SHCreateMemStream;
use windows::core::{GUID, HRESULT, Interface, w};

/// Decoded pictures are large: a 48 megapixel photo takes 192 MB. The page of the web version stops at 64 megapixels.
const MAX_PIXELS: u64 = 100_000_000;

/// COM for the current thread, for as long as the value lives.
pub struct Com(bool);
impl Com {
    pub fn start(model: windows::Win32::System::Com::COINIT) -> Self {
        // SAFETY: no pointers are passed. A thread that already uses another model keeps it, and is not uninitialised by us.
        Com(unsafe { CoInitializeEx(None, model) }.is_ok())
    }
}
impl Drop for Com {
    fn drop(&mut self) {
        if self.0 {
            // SAFETY: balances the successful call in `start`, on the same thread.
            unsafe { CoUninitialize() }
        }
    }
}

enum Failure {
    Windows(windows::core::Error),
    Message(String),
}
impl From<windows::core::Error> for Failure {
    fn from(error: windows::core::Error) -> Self {
        Failure::Windows(error)
    }
}

pub struct WindowsCodecs;
impl Convert for WindowsCodecs {
    fn to_png(&self, image: &[u8]) -> Result<Vec<u8>, String> {
        // Two at a time, so a folder of large photos cannot fill the memory.
        static SLOTS: [Mutex<()>; 2] = [Mutex::new(()), Mutex::new(())];
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let _slot = SLOTS[NEXT.fetch_add(1, Ordering::Relaxed) % SLOTS.len()].lock().unwrap_or_else(PoisonError::into_inner);
        let _com = Com::start(COINIT_MULTITHREADED);
        // SAFETY: COM is ready on this thread, and every object made inside is released before it returns.
        unsafe { convert(image) }.map_err(|failure| match failure {
            Failure::Message(message) => message,
            Failure::Windows(error) => describe(image, &error),
        })
    }
}

fn describe(image: &[u8], error: &windows::core::Error) -> String {
    // The Windows codec is not installed: no decoder for the container, or none for the video data inside it.
    const NO_CODEC: [HRESULT; 3] = [WINCODEC_ERR_COMPONENTNOTFOUND, HRESULT(0xC00D5212_u32 as i32), HRESULT(0xC00D36B4_u32 as i32)];
    if NO_CODEC.contains(&error.code()) {
        match Format::detect(image) {
            Some(Format::Heic) => return "Windows cannot open HEIC photos yet. Install \"HEIF Image Extensions\" and \"HEVC Video Extensions\" from the Microsoft Store, then try again.".into(),
            Some(Format::Avif) => return "Windows cannot open AVIF pictures yet. Install \"AV1 Video Extension\" from the Microsoft Store, then try again.".into(),
            _ => {}
        }
    }
    "Windows cannot convert this picture. It may be damaged. Convert it to PNG or JPEG first.".into()
}

unsafe fn convert(image: &[u8]) -> Result<Vec<u8>, Failure> {
    unsafe {
        let failed = |message: &str| Failure::Message(message.into());
        let factory: IWICImagingFactory = CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)?;
        let input = SHCreateMemStream(Some(image)).ok_or_else(|| failed("There is not enough memory to convert this picture."))?;
        let decoder = factory.CreateDecoderFromStream(&input, null(), WICDecodeMetadataCacheOnDemand)?;
        let is_tiff = decoder.GetContainerFormat()? == GUID_ContainerFormatTiff;
        if is_tiff && decoder.GetFrameCount()? > 1 {
            return Err(failed("This TIFF has several pages, and a PNG can only hold one. Export the pages as separate images first."));
        }
        let frame = decoder.GetFrame(0)?;
        let (mut width, mut height) = (0, 0);
        frame.GetSize(&mut width, &mut height)?;
        if u64::from(width) * u64::from(height) > MAX_PIXELS {
            return Err(failed("Conversion supports pictures up to 100 megapixels."));
        }
        let mut profiles = color_profiles(&factory, &frame)?;
        let format = frame.GetPixelFormat()?;
        let mut source: IWICBitmapSource = frame.cast()?;
        if [GUID_WICPixelFormat32bppCMYK, GUID_WICPixelFormat64bppCMYK, GUID_WICPixelFormat40bppCMYKAlpha, GUID_WICPixelFormat80bppCMYKAlpha].contains(&format) {
            // PNG has no print colours. With a profile they are converted as intended.
            source = if let [Some(profile), ..] = &profiles[..] {
                let (screen, transform) = (factory.CreateColorContext()?, factory.CreateColorTransformer()?);
                screen.InitializeFromExifColorSpace(1)?;
                transform.Initialize(&source, profile, &screen, &GUID_WICPixelFormat24bppBGR)?;
                transform.cast()?
            } else {
                WICConvertBitmapSource(&GUID_WICPixelFormat24bppBGR, &source)?
            };
            profiles.clear();
        } else if [GUID_WICPixelFormat1bppIndexed, GUID_WICPixelFormat2bppIndexed, GUID_WICPixelFormat4bppIndexed, GUID_WICPixelFormat8bppIndexed].contains(&format) {
            source = WICConvertBitmapSource(&GUID_WICPixelFormat32bppBGRA, &source)?;
        }
        // The decoders for HEIC and AVIF turn the picture themselves. TIFF only records how it should be turned.
        if is_tiff {
            for turn in turns(&frame) {
                let whole = factory.CreateBitmapFromSource(&source, WICBitmapCacheOnLoad)?;
                let rotator = factory.CreateBitmapFlipRotator()?;
                rotator.Initialize(&whole, turn)?;
                source = rotator.cast()?;
            }
            source.GetSize(&mut width, &mut height)?;
        }
        encode(&factory, &source, (width, height), &profiles)
    }
}

unsafe fn color_profiles(factory: &IWICImagingFactory, frame: &IWICBitmapFrameDecode) -> Result<Vec<Option<IWICColorContext>>, Failure> {
    unsafe {
        let mut count = 0;
        // Decoders without support for colour profiles answer with an error.
        if frame.GetColorContexts(&mut [], &mut count).is_err() || count == 0 {
            return Ok(Vec::new());
        }
        let mut found = (0..count).map(|_| factory.CreateColorContext().map(Some)).collect::<Result<Vec<_>, _>>()?;
        frame.GetColorContexts(&mut found, &mut count)?;
        found.retain(|context| context.as_ref().is_some_and(|context| context.GetType().is_ok_and(|kind| kind == WICColorContextProfile)));
        Ok(found)
    }
}

/// How a TIFF has to be turned and mirrored so that it looks the way its orientation tag says.
unsafe fn turns(frame: &IWICBitmapFrameDecode) -> Vec<WICBitmapTransformOptions> {
    unsafe {
        let mut value = PROPVARIANT::default();
        let read = frame.GetMetadataQueryReader().and_then(|reader| reader.GetMetadataByName(w!("/ifd/{ushort=274}"), &mut value));
        let inner = &value.Anonymous.Anonymous;
        let orientation = if read.is_ok() && inner.vt == VT_UI2 { inner.Anonymous.uiVal } else { 1 };
        match orientation {
            2 => vec![WICBitmapTransformFlipHorizontal],
            3 => vec![WICBitmapTransformRotate180],
            4 => vec![WICBitmapTransformFlipVertical],
            5 => vec![WICBitmapTransformRotate90, WICBitmapTransformFlipHorizontal],
            6 => vec![WICBitmapTransformRotate90],
            7 => vec![WICBitmapTransformRotate270, WICBitmapTransformFlipHorizontal],
            8 => vec![WICBitmapTransformRotate270],
            _ => Vec::new(),
        }
    }
}

unsafe fn encode(factory: &IWICImagingFactory, source: &IWICBitmapSource, (width, height): (u32, u32), profiles: &[Option<IWICColorContext>]) -> Result<Vec<u8>, Failure> {
    unsafe {
        let failed = || Failure::Message("There is not enough memory to convert this picture.".into());
        let output = SHCreateMemStream(None).ok_or_else(failed)?;
        let encoder = factory.CreateEncoder(&GUID_ContainerFormatPng, null())?;
        encoder.Initialize(&output, WICBitmapEncoderNoCache)?;
        let (mut frame, mut options) = (None, None);
        encoder.CreateNewFrame(&mut frame, &mut options)?;
        let frame = frame.ok_or_else(failed)?;
        frame.Initialize(options.as_ref())?;
        frame.SetSize(width, height)?;
        // The encoder answers with the closest format a PNG can hold, so 16-bit pictures keep their depth.
        let format: GUID = source.GetPixelFormat()?;
        let mut stored = format;
        frame.SetPixelFormat(&mut stored)?;
        if !profiles.is_empty() {
            frame.SetColorContexts(&profiles[..1])?;
        }
        if stored == format {
            frame.WriteSource(source, null())?;
        } else {
            frame.WriteSource(&WICConvertBitmapSource(&stored, source)?, null())?;
        }
        frame.Commit()?;
        encoder.Commit()?;
        read_all(&output)
    }
}
unsafe fn read_all(stream: &IStream) -> Result<Vec<u8>, Failure> {
    unsafe {
        let mut about = STATSTG::default();
        stream.Stat(&mut about, STATFLAG_NONAME)?;
        stream.Seek(0, STREAM_SEEK_SET, None)?;
        let mut out = vec![0; about.cbSize as usize];
        let mut done = 0;
        while done < out.len() {
            let mut read = 0;
            let rest = &mut out[done..];
            stream.Read(rest.as_mut_ptr().cast(), rest.len().min(1 << 30) as u32, Some(&mut read)).ok()?;
            if read == 0 {
                return Err(Failure::Message("The converted picture is incomplete.".into()));
            }
            done += read as usize;
        }
        Ok(out)
    }
}
