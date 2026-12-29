# MetaForge

Image metadata inspection, editing, privacy cleaning, and SEO tools. MetaForge runs in the browser and as a Windows app; both show the same interface and follow the same cleaning rules.

| Folder | Contents |
| --- | --- |
| `src/` | The interface and the web engine (Next.js 16, React 19, TypeScript) |
| `engine/` | The native engine (Rust): reads, cleans and checks images, ZIP archives and folders |
| `desktop/` | The Windows app (Tauri 2) with its right-click menu, command line and installer |
| `tests/` | Tests for both versions, and a comparison of the two engines |
| `scripts/` | Commands that build the native parts and publish a version |
| `release/` | Finished installers. Created by the build and ignored by Git |

## Run the web version

Use Node.js 22.12 or newer. CI uses Node.js 24.

```sh
npm ci
npm run dev
```

No environment variables or backend image service are required. Configure an optional Gemini key in AI Settings. Do not put private credentials in `NEXT_PUBLIC_` variables: those values are shipped to browsers.

## Windows app

The app has everything the web version has, and also works on files where they are:

- **Folders, ZIPs and photos on this PC:** on the *AI Label Remover* page, drop them or choose them. Cleaned copies are saved next to the originals (`photos-clean.zip`, `Holiday-clean`, `photo-clean.jpg`; several loose photos go into a folder named `Cleaned`) or in a folder you choose. Originals are never changed and existing files are never overwritten. Folders can have any size; ZIP archives up to 4 GB and 60,000 files, 256 MB per image.
- **Right-click menu:** *Clean with MetaForge* on folders, ZIPs and images, without opening the window. It uses the cleaning level that was last chosen in the app. On Windows 11 the entry is under *Show more options*.
- **Command line:** `metaforge-cli clean <files, folders or ZIPs>` and `metaforge-cli scan <images>` in the installation folder; `--help` lists the options.
- **HEIC, AVIF, TIFF:** converted to PNG with the codecs of Windows when they have to change. HEIC needs *HEIF Image Extensions* and *HEVC Video Extensions* from the Microsoft Store, AVIF needs *AV1 Video Extension*; the app says so when one is missing.
- **Gemini key:** kept in Windows Credential Manager, encrypted for your Windows account. The page cannot read it back.
- **Updates:** at start, once a day at most, the app asks GitHub whether there is a new version, and shows its number and changes. It is installed only when you click *Update and restart*. Settings, the Gemini key and the right-click menu stay. *App Updates* in the sidebar shows the installed version, checks at once, and turns the daily check off. See [what the check sends](#updates).

Images in the list (inspecting, tags, SEO, exports) are still handled by the web engine, with its limits.

### Build it

Needs Windows 10 or 11, Node.js, [Rust](https://rustup.rs) with the `x86_64-pc-windows-gnu` toolchain, and a [WinLibs](https://winlibs.com) GCC unpacked to `winlibs\mingw64` in the build folder. That folder is `D:\metaforge-build`, or `.metaforge-build` in your user folder without a D: drive; `METAFORGE_BUILD_DIR` changes it. It holds the compiler, downloaded packages and several GB of build output, so it must stay outside the project.

```sh
npm run desktop:build   # interface, app and installer; the installer ends up in release/
npm run desktop:dev     # the app with live reload of the interface
npm run test:engine     # tests of the native parts, and a comparison of both engines byte by byte
npm run test:desktop    # drives the built app: window, dropped files, right-click mode, command line
npm run test:installer  # installs it into a temporary folder, runs the same tests, and uninstalls it
npm run test:update     # builds two test versions and lets the older one update itself from a server on this PC
```

The installer needs no administrator rights and installs for the current user only. It is not signed, so Windows SmartScreen warns when it was downloaded from the internet. A desktop build replaces the web build in `.next`; run `npm run build` again before `npm start`.

### How it is built

- The page never gets a path or access to the disk. Dropped or chosen files are handed to the app by WebView2, and the page only receives a number for each of them.
- The window can only show the app's own pages, and its policy (`desktop/tauri.conf.json`) blocks every connection. Only the native side uses the network: for Gemini, when you ask for an analysis, and for updates.
- A result is written under a temporary name, checked, and renamed when it is complete. Cancelling or closing the app leaves nothing unfinished behind.

### Updates

- The app reads one file, `latest.json` of the newest [release](https://github.com/monikeo/metaforge/releases). The request contains no information about you, your files, or the installed version. GitHub sees your internet address, like any website. Without a connection nothing happens.
- Every installer is signed for its version. The app refuses one with a missing or wrong signature, one that was signed for another version, and any version that is not newer.
- An update waits while the right-click menu or the command line is cleaning. When images are loaded or a job is running in the window, the app asks first.
- A copy that did not come from the installer, such as a build of your own, never checks. Version 0.1.0 is the first one with this function, so it has to be installed by hand.

### Publish a version

Once, before the first release, create the key that signs updates. Choose a password when it asks for one:

```powershell
npx tauri signer generate --write-keys "$HOME\.tauri\metaforge.key"
```

Put the content of `metaforge.key.pub` into `desktop/tauri.conf.json` as `pubkey`. The other file, `metaforge.key`, is the private key. It must never get into the project, a chat or a log. Keep a copy of it and its password in a safe place that is not on this PC: **without them, installed apps can never be updated again**, and everyone would have to install a new version by hand. Whoever has both can send programs to all users.

For every version:

1. Raise the version, for example with `npm version 0.2.0 --no-git-tag-version`. `package.json` is the only place that sets it.
2. Describe the changes in `CHANGELOG.md` under `## 0.2.0`. Installed apps show this text.
3. Merge both into `main` on GitHub, and pull.

Then this one command publishes it:

```sh
npm run desktop:release
```

It asks for the password of the key, checks that the project is the newest state of `main`, builds and tests the app, signs the installer, and checks the signature like an installed app does. After you typed the version to confirm, it creates the tag and the release with the installer and `latest.json`. It needs the [GitHub command line](https://cli.github.com), signed in with `gh auth login`. `npm run desktop:release -- --prepare` does the same without publishing. `METAFORGE_UPDATE_KEY` sets another place for the private key.

A published version cannot be taken back from those who installed it. Fix a bad one with a higher version.

## Verification

```sh
npm run typecheck
npm run lint
npm run test:lint
npm test
npm run build
npm audit
```

The regression suite uses Node's assertions and TypeScript already installed in this project. It verifies actual image metadata bytes, Unicode round trips, location cleaning, AI label detection and removal (C2PA, IPTC source types, prompts) with unchanged pixel data and no false positives on look-alike words, Ultra HDR gain maps and MPF indexes across edits, lossless GIF cleaning, ZIP archive cleaning (folders, names, dates, nested archives, sidecar and system files, fallback stripping, decompression-bomb and forged-size limits, encrypted and invalid archives), immutable history, concurrent edits, batch results and cancellation, presets, filenames, sitemap validation, EXIF date and UTF-8 encoding, snapshot integrity against edits made by other tools, AI batch generation with a mocked Gemini client, and CSV/JSON export escaping. Browser decoding is verified separately from the test suite's Image stub.

`npm test` also runs `tests/hardening.cjs`: private data planted in every known metadata carrier must be gone after cleaning, single-tag edits must keep everything else, and forged or randomly damaged files must be handled within a time limit.

For browser QA, install Firefox and WebKit through the included Playwright dependency, start the production app on port 3100, and run:

```sh
npx playwright install firefox webkit
npm run build
npm start -- --port 3100
# In another terminal:
npm run test:browser
```

`BASE_URL` overrides the preview URL. Firefox is the default. To repeat the suites in Edge, set `BROWSER_ENGINE=chromium` and `BROWSER_CHANNEL=msedge`; without a channel, Chromium uses Playwright's installed browser. Set `BROWSER_ENGINE=webkit` for Safari-engine coverage. `PLAYWRIGHT_MODULE` can point to an existing Playwright installation. It runs four suites: `interactions` (navigation, history, dialogs, header controls), `browser-audit` (core workflows and widths from 320px to 1920px), `features` (imports, exports, ZIPs, presets and unsupported or damaged files; it checks the contents of every download and that nothing is sent to another server; `ONLY=text` runs matching checks), and `ui-behaviour` (keyboard, focus, labels and touch targets). Screenshots and test logs are local artifacts and are ignored by Git.

`npm run test:apple` checks WebKit with iPad and iPhone touch/viewport emulation, portrait/landscape navigation, settings and actual metadata downloads. This is separate from `npm run test:safari`, which uses Apple's SafariDriver on macOS or an iPadOS Simulator. `npm run test:android` checks Chrome with the profiles of three Android phones, a foldable and a tablet (touch, screen size, pixel density and user agent); `DEVICE=Pixel` limits the run. The GitHub Actions workflow runs the three browser engines, the Android and Apple emulation, and native macOS Safari. Native Safari on the iPadOS Simulator only runs when the workflow is started by hand (*Actions* → *Production readiness* → *Run workflow*), because the simulator often does not start or react. Physical device and software-keyboard testing remains a separate hardware check.

For an online development smoke check, point `BASE_URL` at the dev server and set `TEST_DEVELOPMENT=1`. The production run also tests workspace navigation with the network disabled. Style scanning is limited to `src/` so QA artifacts do not trigger development rebuilds.

The full dependency audit, including development tools, is clear. Oxlint replaces the vulnerable ESLint dependency chain. The migrated configuration preserves 78 supported rules, including React Hooks, React Compiler, Next.js and accessibility checks. `test:lint` verifies that invalid hooks, blocking scripts and invalid ARIA attributes are still rejected. Lint warnings fail the check. The migration omitted deprecated/obsolete ESLint bookkeeping rules and the unavailable Next.js relative-location-assignment rule; this app uses validated workspace navigation helpers instead.

Development and production builds use Webpack because Turbopack repeatedly failed to launch its CSS worker on the audited Windows host. Fonts are local, so builds do not need Google Fonts access.

`engine/` follows the rules of `src/lib` exactly. When one of them changes, change the other too: `node tests/engine-parity.cjs` runs both on the same images, ZIP archives and damaged files, and compares every finding and every byte written.

## Working with images

- **Import:** choose files, drop images, whole folders or ZIP archives onto the page, or paste a copied image or screenshot (Ctrl/⌘+V). Dropping a file anywhere in the studio imports it rather than navigating away from your session. The images inside a ZIP (and ZIPs inside it) join the queue; on the AI Label Remover page a dropped ZIP is cleaned into a new archive instead. Unsupported files (SVG, BMP, documents) are skipped up front and reported, and an unreadable file in a dropped folder no longer cancels the rest of the drop.
- **Batch jobs:** GPS removal, sanitizing, presets, bulk edits, renames, and AI SEO report progress per image. Imports can be cancelled too. A running job can be cancelled from the header or the Batch Processing view; images already processed keep their changes.
- **AI SEO in bulk:** with a Gemini key configured, *Batch Edit → AI SEO* (or the command menu) generates a title, caption, alt text, and keywords for selected images. It can skip images that are already complete and either save results into the files or keep them as drafts. Key, permission, and quota errors stop the job instead of failing every remaining image.
- **Exports:** single images, a ZIP of all or selected images, a JSON catalog, and a CSV spreadsheet (titles, captions, keywords, attribution, camera data, GPS, privacy findings, and AI label findings). CSV cells that start with formula characters are prefixed so spreadsheets do not execute them.

## AI Label Remover

The **AI Label Remover** workspace (sidebar, mobile *More* sheet, command menu, or *Remove AI labels* in the Studio's privacy panel) finds and removes the metadata that platforms such as Instagram, Facebook, Threads, TikTok, and LinkedIn read to show "AI info" labels, plus the AI traces other tools leave behind.

Every import is scanned for:

| Signal | Where it is stored | Read by platforms for labels |
| --- | --- | --- |
| C2PA Content Credentials that declare AI (an AI digital source type anywhere in the manifest store, or an AI tool as claim generator) | JPEG APP11 JUMBF (including manifests split across packets), PNG `caBX`, WebP `C2PA`, or a byte search in other containers | Yes |
| IPTC digital source type (`trainedAlgorithmicMedia`, `compositeWithTrainedAlgorithmicMedia`, `algorithmicMedia`, …) | XMP | Yes |
| IPTC AI fields (`AISystemUsed`, `AIPromptInformation`, …) and the Chinese AIGC implicit label | XMP | Yes |
| Prompts, parameters, and workflow graphs (Stable Diffusion, ComfyUI, InvokeAI, NovelAI, Fooocus, Midjourney job text) | PNG text chunks, EXIF `UserComment` and descriptions, XMP | No |
| AI tool names (Firefly, DALL·E, Midjourney, Imagen, …), AI steps in edit history, AI keywords, and "AI-generated" text | EXIF software fields, XMP `CreatorTool` and `History`, keywords, JPEG comments | No |

Ambiguous words (for example *Firefly*, *Gemini*, *Flux*, or *Runway*) only count in software fields, so a photographer called "Firefly Studio" or a caption about a fashion runway is not flagged. Non-AI source types such as `digitalCapture` and `computationalCapture` are kept, and so are Content Credentials that cameras and phones add to ordinary photos.

Three cleaning levels are available; the choice is remembered in this browser:

- **AI labels only:** removes the signals above (and the XMP `dcterms:provenance` pointer to a removed manifest) and keeps camera data, location, copyright, SEO fields, and camera-signed Content Credentials. JPEG scan data, PNG `IDAT`, and WebP frames are copied unchanged.
- **AI labels + location & device:** also removes all Content Credentials, GPS and place names, serial numbers, owner, host computer, software, XMP document IDs, MakerNotes, and thumbnails.
- **Everything:** removes all metadata but keeps the ICC colour profile and orientation (no re-encoding), and optionally the creator and copyright, unless those name an AI tool.

After cleaning, the new file is parsed and scanned again. If any marker (or, for the location level, GPS or a device identifier) remains, the image is left unchanged and the job reports why. Each change is recorded in the image history and can be restored. HEIC, AVIF, and TIFF are converted to PNG. GIF is cleaned block by block: comments, XMP, and other application blocks that carry AI markers are removed (all of them at the stricter levels), while frames, timing, transparency, looping, and the colour profile are copied unchanged.

### ZIP archives

*Clean a ZIP archive* on the same page takes a `.zip` (drop it, choose it, or use *Clean a ZIP Archive* in the command menu) and downloads a cleaned copy named `<name>-clean.zip` with the same folders, file names, and file dates. It uses the selected cleaning level and does not touch the image queue, so archives with thousands of images work.

- Every image is identified by its content, not its extension, cleaned, and scanned again. Only verified results go into the new archive. Images without AI metadata (at *AI labels only*) are copied byte for byte.
- **Strip fully when a marker remains** (on by default): if the chosen level leaves a marker behind (for example AI metadata inside an Ultra HDR gain map, which *AI labels only* keeps), that image's metadata is removed entirely, losslessly. With the option off, or if even that fails (a damaged image), the file is left out of the archive and listed with the reason.
- **Remove AI sidecar files** (on by default): prompt, caption, workflow, and XMP files next to an image (`photo.txt`, `photo.json`, `photo.png.xmp`) are left out when they carry AI metadata; at *Everything*, XMP sidecars are always left out. Other documents are kept unchanged; the report notes those that mention AI.
- **Remove system files** (on by default): `__MACOSX` folders, AppleDouble `._` files, `.DS_Store`, `Thumbs.db`, and `desktop.ini`. AppleDouble files can carry the address a file was downloaded from.
- Nested ZIPs are cleaned the same way, three levels deep. The archive comment and entry comments are not copied. Already-compressed images are stored rather than deflated again, which keeps packaging fast.
- Limits: 1 GB per archive, 10,000 files, 100 MB per image, and 2 GB uncompressed in total. Decompressed bytes are counted as they stream, so an archive that understates its sizes (a decompression bomb) is stopped. Password-protected and damaged archives are refused with a clear message. Tested in Chrome with a 1,011 MB archive and with 10,000 files; the page stays usable while they are cleaned.
- The result card lists every file with its outcome (*Cleaned*, *Fully stripped*, *Already clean*, *Kept as is*, *Removed*, *Left out*), the markers it carried, and the reason for anything left out. A CSV report is available, and the job appears in the Batch Queue, where it can be cancelled. The last three cleaned archives stay in memory so they can be downloaded again.

This removes metadata only. Invisible watermarks embedded in the pixels (such as Google SynthID) are not metadata and are not changed, and platforms can still label images from their own detection or posting disclosures.

## Data and privacy

- A Content-Security-Policy (`next.config.ts`) makes the browser refuse connections to anything except this app and the Gemini API. Pages are static, so `script-src` needs `'unsafe-inline'` for the scripts Next.js adds.
- Files are read and cleaned in up to three Web Workers with a time limit per file, so a damaged or hostile file cannot freeze the page. Workers stop after a few idle seconds. Without worker support, the same code runs on the page.
- When metadata exists but cannot be read, the Privacy Shield says so instead of reporting the image as clean.
- Parsing, metadata writing, cleaning, history, JSON, and ZIP generation run locally in JavaScript. Images and their history remain in memory and are lost when the page reloads. Original source files are never overwritten.
- Manual title, caption, alt text, and keyword editing works with AI disabled. Saving writes the draft into the downloadable image.
- Explicit Gemini analysis sends a re-encoded image preview directly to Google. Embedded source metadata is removed from that preview. Disabling AI cancels an active request; network failures, timeouts, malformed responses, and quota errors are surfaced without overwriting the draft.
- Canvas exports validate the actual encoded format and reject empty output. If a browser returns PNG for a JPEG request, sample imports retain native EXIF/GPS in PNG and Gemini receives the matching MIME type. Encoding has a timeout and reports failures.
- The optional API key, model selection, and presets are saved in browser local storage. This storage is not encrypted. Clear the key on shared devices.
- New API configurations default to `gemini-3.5-flash-lite`; current Flash models and legacy 2.5 models are selectable. Existing legacy model selections are retained when a key is already configured. Google restricts 2.5 model access for new projects; see the [model catalog](https://ai.google.dev/gemini-api/docs/models).
- Object URLs are released on replacement, removal, and queue clearing. Mutations are serialized and batch jobs report actual per-file successes and failures.
- History retains up to 50 restorable snapshots per image for this session. Snapshots share the image data that an edit does not change, so they stay small. JSON exports contain current metadata and omit historical blobs and previous sensitive metadata.

## Format support

| Format | Read | Write / clean |
| --- | --- | --- |
| JPEG | EXIF, GPS, IPTC, XMP, camera metadata | Native EXIF and Unicode XMP edits; metadata packet removal |
| PNG | EXIF and uncompressed/compressed text chunks | XMP and native EXIF edits; metadata chunk removal preserving image data and animation |
| WebP | EXIF and XMP packets | XMP and native EXIF edits; metadata chunk removal preserving image data and animation |
| TIFF | EXIF, GPS, IPTC, XMP | JSON export; cleaning converts to PNG if the browser can decode the image (Safari can) |
| HEIC | EXIF, GPS, XMP, colour profile | JSON export; cleaning converts to PNG if the browser can decode the image (Safari can) |
| AVIF | EXIF, GPS, XMP, colour profile | JSON export; cleaning converts to PNG |
| GIF | Preview, comments, and XMP | Lossless cleaning of comments, XMP, application blocks, and appended data; frames and looping are kept |

Imports validate file signatures and allow up to 100 MB per image, with a queue limit of 500 images and 256 MB of source files. Browser canvas conversion is limited to 64 megapixels. Corrupt or unsupported writes produce an error and retain the last valid image. TIFF and HEIC files that the browser cannot draw but that carry EXIF are imported with a placeholder, so their metadata can still be read and exported.

Custom tags are stored in a MetaForge XMP namespace. Standard title, description, creator, rights, and keywords are also written as Dublin Core XMP; accessible alt text uses the IPTC XMP accessibility property. Other applications may not display custom fields. Existing IPTC editorial fields migrate to XMP when edited.

Equivalent fields are kept in step: artist, copyright, and caption are written to native EXIF (JPEG, and PNG/WebP files that already carry EXIF) as well as IPTC and XMP, so other apps show the same values. EXIF text is stored as UTF-8, which ExifTool and current operating systems read, so `©` and non-Latin names survive. Date tags are written in the EXIF `YYYY:MM:DD HH:MM:SS` format; ISO dates are converted. The MetaForge XMP snapshot never contains GPS coordinates, and it records checksums of the native EXIF and the visible XMP fields: if another tool edits the file later, its values take precedence over the older snapshot on re-import. XMP written by other tools (for example Lightroom's `dc:title`, `dc:description`, `dc:subject`, and alt text) fills the SEO fields when IPTC is absent, and Stable Diffusion parameters stored in a Unicode EXIF `UserComment` are decoded.

GPS removal clears the native GPS directory and the MakerNotes and thumbnail that could repeat it, and removes coordinates and place names (city, country, location) from XMP and IPTC. Titles, captions, keywords, alt text, and copyright stay. If a location is still detected afterwards (for example inside free-form text), the image falls back to full cleaning. Social cleaning retains artist/copyright attribution where present. Full cleaning keeps rendering and colour information: the ICC profile and Adobe colour transform for JPEG, and colour chunks for PNG/WebP. Rotated JPEGs keep a minimal EXIF block with only the orientation, so they are not re-encoded; JFIF extension thumbnails, which can show an uncropped original, are removed.

Images appended after a JPEG and listed in its Multi-Picture Format (MPF) index, such as Ultra HDR gain maps and camera preview images, are kept when tags, SEO fields, or AI labels (*AI labels only*) are edited: the MPF offsets and primary size are updated, and the Ultra HDR markers in the main XMP (`hdrgm:Version` and the GContainer directory) are carried into the rewritten packet. GPS removal, serial removal, social and full cleaning, and the stricter AI levels drop these images and their index, because they can carry their own metadata. Data appended without an MPF index, such as motion-photo video, is removed by every write. Unsupported formats may be converted to PNG with a matching filename extension. The privacy score flags detected metadata; it does not analyze identifying content visible in the pixels.

ZIP exports disambiguate duplicate filenames. The sitemap builder validates the website URL and generates URLs under `/gallery/` and `/images/`; deploy your images at those paths before submission. Sitemap generation does not publish or upload images.

Fonts are bundled locally for reliable builds and served from this app. Geist's SIL Open Font License is included in `src/app/fonts/OFL.txt`.
