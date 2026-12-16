# Project decisions

## 2026-12-16 · Commercial Studio

- Studio embeds opt out of the Continuous ticker’s per-lap data cache. The normal cache keeps visible scores frozen until their chip leaves the viewport. The editor needs score edits to reach the existing flash animation immediately. Other hosts keep the cache and the same ticker code (E04).
- The editable bar export uses a 64 px strip with 50 px chips for both preview modes. It keeps overflow chips in the SVG beyond the initial crop so editors can pan the strip without rebuilding artwork. The saved preset retains the live preview mode.
- Weather inputs use Fahrenheit. The dashboard adapter converts them to Celsius once because the desktop formatter handles display units.
