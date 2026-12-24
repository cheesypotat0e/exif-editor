# Third-party notices

The EXIF editor itself is MIT licensed (see `LICENSE`). HEIC support uses the
codec libraries below. They are **not** part of the app script: they are
separate files, served from `codecs/` next to the app, and downloaded only when
a HEIC photo is opened or saved. JPEG-only use never loads them.

| File in `codecs/` | Package (pinned) | Contains | Licence | Used for |
| --- | --- | --- | --- | --- |
| `libheif-bundle.js` | [libheif-js](https://github.com/catdad-experiments/libheif-js) 1.23.5 | [libheif](https://github.com/strukturag/libheif) 1.23.x, [libde265](https://github.com/strukturag/libde265) 1.0.15 | LGPL-3.0 | Decoding HEIC (previews, and re-encoding or converting to JPEG) |
| `elheif-wasm.js` | [elheif](https://github.com/hpp2334/elheif) 0.1.0 | libheif, libde265, [Kvazaar](https://github.com/ultravideo/kvazaar) 2.3.1 | elheif: MIT; libheif and libde265: LGPL-3.0; Kvazaar: BSD-3-Clause | Encoding HEIC (resize, timestamp label, JPEG to HEIC) |

The files are the unmodified `libheif-wasm/libheif-bundle.js` and
`pkg/elheif-wasm.js` from those npm packages at exactly those versions
(`package.json` pins them without a range). The licence texts are copied next
to them: `LICENSE-libheif.txt` (LGPL-3.0, and the MIT text for libheif's sample
code) and `LICENSE-elheif.txt` (MIT). The libheif-js binary also contains
references to other codec libraries that this app never calls (for example
dav1d, OpenJPEG and vvdec); the exact build configuration is documented by
libheif-js.

## Replacing the LGPL libraries

libheif and libde265 are licensed under the GNU LGPL version 3. To keep them
replaceable, they are kept out of the app script and loaded as plain files:

- Their corresponding source code is the upstream source at the versions
  above (the repositories linked in the table, and the npm packages
  `libheif-js@1.23.5` and `elheif@0.1.0`, which contain the built files).
- To use a modified build, replace `codecs/libheif-bundle.js` and/or
  `codecs/elheif-wasm.js` with your own build that exposes the same interface
  (`libheif.HeifDecoder`, and `globalThis.__init__ELHEIF_MODULE` with
  `jsEncodeImage`). Nothing in the app is built against them or checks their
  contents.
- Reverse engineering for debugging such modifications is permitted.

## Patents

HEIC images are compressed with HEVC (H.265). The libraries above are
licensed as software, but **HEVC is covered by patents** held by several
patent pools and companies, and their licences do not grant patent rights.
Whether using or distributing an HEVC encoder or decoder requires a patent
licence depends on where you are and how you use it. Whoever hosts this app
is responsible for checking that. Opening, editing the metadata of, and
saving HEIC files in the browser all happen on the user's device; nothing is
uploaded.

## Development and test only (not shipped)

- [exiftool-vendored](https://github.com/photostructure/exiftool-vendored.js)
  (MIT), which bundles [ExifTool](https://exiftool.org) (Artistic License / GPL),
  validates the files the tests produce.
- ImageMagick and FFmpeg, when present, are used as independent decoders in
  the tests. The test photos are synthetic; see
  `src/__tests__/fixtures/heic/README.md`.

## Photoshop metadata

The app uses `@noble/hashes` to calculate the legacy IPTC digest.

The MIT License (MIT)

Copyright (c) 2022 Paul Miller (https://paulmillr.com)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the “Software”), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
