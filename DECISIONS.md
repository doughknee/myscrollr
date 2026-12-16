# Project decisions

## 2026-12-16 · Commercial Studio

- Studio embeds opt out of the Continuous ticker’s per-lap data cache. The normal cache keeps visible scores frozen until their chip leaves the viewport. The editor needs score edits to reach the existing flash animation immediately. Other hosts keep the cache and the same ticker code (E04).
- The editable bar export uses a 64 px strip with 50 px chips for both preview modes. It keeps overflow chips in the SVG beyond the initial crop so editors can pan the strip without rebuilding artwork. The saved preset retains the live preview mode.
- Weather inputs use Fahrenheit. The dashboard adapter converts them to Celsius once because the desktop formatter handles display units.
- "Fit" stage width is a studio UI flag, not part of the preset. It is saved per browser and sent to the pop-out beside the state, so a shared preset always carries a real pixel width.
- A weather city can carry an optional short `alert`. The bar already shows it in place of the high/low range, so the studio only passes it through. Old presets without it still load.
- A shared link opens as a preview. It replaces the producer's saved studio only after their first edit, and the link is cleared from the address bar at that point.
- Picking a built-in preset keeps the stage framing (backdrop, width, scale). A producer who has set up a capture should not lose it by trying another story. An imported preset file or a shared link is a whole saved studio, so it restores the framing too; Undo brings the old one back.
- One "3s delay" switch in the cue bar covers every score cue, instead of one per game.
- The toolbar shows preset pills only from 1536 px up and a menu below that. Five pills plus five actions overflow at 1440.
- The cue bar has Pages/Continuous instead of Pause/Resume. The embed has no pause message, and a fake one would not freeze the real bar.
- PNG exports embed the two fonts in the SVG before drawing. A canvas cannot see the page's fonts, so numbers would fall back to a system face.
- `/studio` is left out of the site's fixed demo bar, which would sit over the stage and end up in captures.
