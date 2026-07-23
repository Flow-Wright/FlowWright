# FlowWright brand assets

The master mark is the custom `W` used inside the `FLOWWRIGHT` wordmark. Keep
the mark geometry unchanged when producing additional formats.

## Core assets

- `flowwright-wordmark.svg`: primary blue wordmark for light backgrounds.
- `flowwright-wordmark-black.svg`: one-color wordmark for light backgrounds.
- `flowwright-wordmark-white.svg`: one-color wordmark for dark backgrounds.
- `flowwright-mark.svg`: primary blue mark on a transparent background.
- `flowwright-mark-black.svg`: black mark on a transparent background.
- `flowwright-mark-white.svg`: white mark on a transparent background.
- `flowwright-mark-tile.svg`: square product-mark tile used by the in-app lockup.
- `mascot-beaver-badge.svg`: vector mascot badge — the canonical source used by the in-app mascot.
- `mascot-beaver-full.png`: 1024 px transparent full-body mascot.
- `app-icon-1024.png`: transparent high-resolution beaver app icon master.
- `app-icon-512.png`: 512 px transparent general-purpose app icon.
- `favicon-16.png`, `favicon-32.png`, and `favicon-48.png`: transparent
  browser icons cropped for legibility at small sizes.
- `apple-touch-icon.png`: 180 px opaque Apple touch icon on the mascot's
  original warm off-white background.

The multi-size `favicon.ico` is stored one directory above because browsers
request it from the public root by convention.

The mascot PNGs preserve the downloaded raster artwork without generative
changes. Their edge-connected off-white backgrounds were removed, the cutouts
were contracted by one source pixel to avoid light halos on dark surfaces, and
all exported PNGs are stripped to 8-bit color. Keep the original downloads in
`imagetemp/` as source material; derive smaller sizes from the largest matching
asset rather than repeatedly resizing a thumbnail.

## Color

- FlowWright Blue: `#075B92`
- Interactive Blue: `#38A7E0`
- Interactive Blue Tile: `#0D2532`
- Near Black: `#0A0D0C`
- White: `#FFFFFF`

Use FlowWright Blue for the logo and Interactive Blue for controls, focus,
links, and selected navigation on dark product surfaces. Lime is a semantic
status color reserved for successful or online states; it is not a brand
accent.

Do not add gradients, shadows, outlines, or alternate accent colors to the
logo. The wordmark letterforms are outlined from Space Grotesk Bold, licensed
under the SIL Open Font License 1.1.
