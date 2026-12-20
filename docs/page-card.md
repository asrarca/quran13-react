# PageCard — The Mushaf Page

`PageCard` ([app/components/PageCard.tsx](../app/components/PageCard.tsx)) draws one
mushaf page: the scanned image plus everything laid over it (page edges, spine
shadow, highlights, navigation flashes, rakat markers).

It holds no state. [Reader.tsx](../app/Reader.tsx) owns the data, the press
handling and the swiper, and renders one `PageCard` per slide: the current page
and up to 10 on either side.

---

## Contents

1. [Conventions](#1-conventions)
2. [Page edge lines](#2-page-edge-lines)
3. [Spine shadow](#3-spine-shadow)
4. [Line bands](#4-line-bands)
5. [Highlights](#5-highlights)
6. [Navigation flashes](#6-navigation-flashes)
7. [Rakat markers](#7-rakat-markers)
8. [Long press](#8-long-press)
9. [Page image](#9-page-image)
10. [Debug grid](#10-debug-grid)
11. [Layer order](#11-layer-order)
12. [Known limitations](#12-known-limitations)

---

## 1. Conventions

Two off-by-one differences cause most mistakes here.

**Page numbers.** The `candidate` prop is the internal page number. The reader
sees `candidate + 1`. "Odd" and "even" below always mean the **displayed** number,
which is why the code tests `(candidate + 1) % 2`.

**Line numbers.** The base depends on the feature:

| Data | Line base |
|---|---|
| `highlights`, `rakatMarkers` | 0-based (index into `bands`) |
| `flashLine`, `flashAyah` | 1-based (`bands[line - 1]`) |

**Sides.** An open mushaf has odd pages on the left and even pages on the right:

| Displayed page | Sits on the | Edge lines | Spine shadow and rakat markers |
|---|---|---|---|
| Odd | Left | Left edge | Right edge |
| Even | Right | Right edge | Left edge |

---

## 2. Page edge lines

Thin vertical gray lines on the outer edge look like the stack of pages beneath.
They show which side of the mushaf you are on and how far through it you are.

As in a printed copy, the right-hand stack (pages already read) grows and the
left-hand stack (pages remaining) shrinks:

| Where you are | Left-side page | Right-side page |
|---|---|---|
| Beginning (pages 3–4) | 8 | 2 |
| About a quarter in (213–214) | 7 | 4 |
| Middle (423–424) | 5 | 5 |
| About three quarters in (635–636) | 4 | 6 |
| End (845–846) | 2 | 8 |

`edgeLineCount()` calculates the count, changing it evenly across the book and
rounding to a whole line:

```
progress = (candidate - FIRST_PAGE) / (LAST_PAGE - FIRST_PAGE)

right side = 2 + 6 × progress
left side  = 8 - 6 × progress
```

Each line is 1px wide with a 1px gap, so `n` lines take `2n - 1` pixels.

| To change | Edit |
|---|---|
| Fewest and most lines | `MIN_EDGE_LINES`, `MAX_EDGE_LINES` |
| How dark the lines are | The `0.75` opacity in the `repeating-linear-gradient` |

Line width is fixed in pixels, but the page scales with the screen. On a phone
390px wide, 8 lines take 15px: they stop just short of the printed border but can
cross the small margin notes, such as ruku marks. Check a narrow screen before raising the maximum.

---

## 3. Spine shadow

A soft gradient on the side opposite the edge lines suggests the page curving into
the spine. It is strongest at the edge and fades out over 8% of the page width.

The `dark-invert` theme uses a faint white gradient instead, because a dark shadow
would not show on a black page.

| To change | Edit |
|---|---|
| Width | `GUTTER_SHADOW_WIDTH` |
| Strength | The `0.22` (normal) or `0.16` (`dark-invert`) in the gradient |

---

## 4. Line bands

Everything attached to a line of text is positioned with **bands**. A band is the
rectangle around one line, stored as fractions (0–1) of the page's width and
height, so overlays stay aligned at any size.

`computeBands()` in `Reader.tsx` builds them from each mushaf's `lineCoordinates`
in [data/quran-data.json](../data/quran-data.json). Most pages share the `default`
set of 13 lines. Pages with a different layout, such as the two ornate opening
pages, have their own entry under a padded internal page number (`"001"`).

If overlays are misaligned on one page, add or correct that page's entry rather
than adjusting `PageCard`.

---

## 5. Highlights

Each highlighted line gets a full-width color overlay at 35% opacity. Multiply
blending keeps the text readable underneath. There is one color per line, taken
from `HIGHLIGHT_COLORS` in [app/types.ts](../app/types.ts). An unknown color key
falls back to yellow.

---

## 6. Navigation flashes

A temporary yellow overlay shows where a jump landed. It is separate from the
user's highlights and is never saved.

| Type | Prop | Covers | Duration |
|---|---|---|---|
| Line flash | `flashLine` | One whole line | 1.5s fade |
| Ayah flash | `flashAyah` | The exact ayah, across lines and pages | 6s (`AYAH_FLASH_MS`), fading at the end |

For an ayah flash, `ayahFlashSegments()` works out one rectangle per line. The
first and last are trimmed to where the ayah starts and ends. Those horizontal
positions are percentages measured from the **right** margin, because the text runs
right to left.

`flashKey` changes on every jump, which restarts the animation when the user jumps
to the same place twice. If both flash types apply, `Reader` passes only the ayah
flash.

---

## 7. Rakat markers

A numbered gray circle, centered on its line, at the spine side of the page. Huffaz
use these to mark rakat breaks in Taraweeh.

---

## 8. Long press

Holding a line for 600ms opens the highlight and rakat picker. `PageCard` only
forwards pointer events; the logic is in `Reader.tsx`:

- Moving more than 10px cancels the press, so swipes and scrolls don't trigger it.
- Pressing outside the text lines does nothing.
- The tap that follows a long press is ignored, so it doesn't toggle the nav bar.

The overlays use `pointer-events-none` so that they never block a press. Do the
same for any new one. `PageCard` also turns off text selection and the browser's
long-press menu.

---

## 9. Page image

`imagePath()` builds the file path from the active mushaf's settings:

```
{dir}/{filePrefix}{page + pageOffset, padded to 3 digits}.{fileExtension}
```

For example, internal page 4 in `original_tajweed` (offset 3) is
`/quran-pages/original_tajweed/page-007.jpg`.

- **Dark mode:** `dark-invert` inverts the image. `dark` leaves it unchanged.
- **Missing image:** if the image fails to load, `PageCard` calls `onMissingImage`
  and shows a translated message instead of the page and its overlays. Switching
  mushaf clears the list of missing images.

---

## 10. Debug grid

On localhost, numbered vertical lines cover each page from 0 (right margin) to 100
(left). They are for reading off the horizontal ayah positions stored in
`data/ayah-map.json`. The grid never appears on the live site. `IS_LOCALHOST` in
`Reader.tsx` controls it.

---

## 11. Layer order

From back to front:

1. Page image
2. Edge lines
3. Spine shadow
4. Highlights
5. Navigation flash
6. Rakat markers
7. Debug grid (localhost only)

---

## 12. Known limitations

- **The first line doesn't sync.** Highlights and rakat markers on the top line are
  saved as line 0, but the sync database only accepts lines from 1 up
  (`check (line >= 1)` in `0001_reader_sync.sql`). They work on the device where
  they were made.
- **The missing-image message shows the wrong page number.** It uses the internal
  number, one less than the page shown in the header. The image's alt text has the
  same problem.
- **Highlights are hard to see in `dark-invert`.** Multiply blending has no effect on
  a black background, so only the light text picks up the color.
