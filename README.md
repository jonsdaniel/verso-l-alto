# Verso l'Alto

"To the heights" — tools for the Frassati brothers to climb higher in soul, body, mind and brotherhood.

Plain static HTML: no build step, no accounts. Each tool saves its data on the user's own phone (browser storage).

## Layout

| Path | What |
| --- | --- |
| `/` | Home page listing every tool, grouped by facet |
| `/advent/` | Advent 2026 daily checklist (Nov 29 – Dec 24) |
| `/icons/` | Home-screen icons (180×180 PNG) |

## Adding a tool

1. Make a folder, e.g. `lent-2027/`, with a self-contained `index.html`. Link back to `../`.
2. Add an entry to the `TOOLS` array in `/index.html`:
   `{facet:"soul", name:"Lent 2027", desc:"…", href:"lent-2027/", icon:"icons/lent-180.png", from:"2027-02-10", to:"2027-03-27", feature:true}`
   - `facet`: `soul`, `body`, `mind` or `brotherhood`
   - `from`/`to` (optional): shows "Starts…" / "Day N of M"
   - `feature: true` puts it under "Open now" until `to` passes
3. Use a unique `localStorage` key in the tool so tools don't overwrite each other.

## Hosting

Cloudflare Pages connected to this repo: framework preset **None**, build command empty, output directory `/`.
