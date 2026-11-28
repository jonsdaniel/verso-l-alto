# Verso l'Alto

"To the heights" — tools for the Frassati brothers to climb higher in soul, body, mind and brotherhood.

Static pages in `public/`, plus a small Cloudflare Worker (`src/worker.js`) for accounts, saved progress, check-in partners and partner messages, stored in Cloudflare D1. The database tables create themselves on first use.

## Layout

| Path | What |
| --- | --- |
| `public/index.html` | Home page listing every tool, grouped by facet |
| `public/advent/` | Advent 2026 checklist (Nov 29 – Dec 24); saves to your account when signed in, otherwise on the phone |
| `public/pft/` | Frassati PFT: log results, current score (best per event, last 90 days), what you need, group board. Tables in `pft/tables.js` from the Frassati Society standards PDF |
| `public/checkins/` | Check-in partner, partner messages, the group list, account settings |
| `public/login/` | Sign in / create account (name + password + group code) |
| `public/app.js` | Shared helpers (`VLA.api`, `VLA.me`) |
| `src/worker.js` | API under `/api/*` |
| `wrangler.jsonc` | Worker config: assets, D1 binding |

## Adding a tool

1. Make a folder, e.g. `lent-2027/`, with a self-contained `index.html`. Link back to `../`.
2. Add an entry to the `TOOLS` array in `/index.html`:
   `{facet:"soul", name:"Lent 2027", desc:"…", href:"lent-2027/", icon:"icons/lent-180.png", from:"2027-02-10", to:"2027-03-27", feature:true}`
   - `facet`: `soul`, `body`, `mind` or `brotherhood`
   - `from`/`to` (optional): shows "Starts…" / "Day N of M"
   - `feature: true` puts it under "Open now" until `to` passes
3. Save per-person data with `PUT /api/state/<tool-name>` and load it with `GET /api/state/<tool-name>` (any JSON object up to 64 KB). Keep a `localStorage` copy so the tool still works signed out or offline.

## Hosting

Cloudflare Workers, connected to this repo (pushes to `main` deploy automatically). Needs:
- the D1 database `verso-l-alto` (ID in `wrangler.jsonc`)
- a secret `GROUP_CODE` (Settings → Variables and Secrets): the phrase people need to create an account

The first person to create an account is the admin and can set temporary passwords for anyone who forgets theirs (Check-ins → Your account).

## Reviewing changes before they go live

New work goes on a branch (never straight to `main`). To review:
1. In GitHub Desktop, fetch and switch to the branch; diffs show there or in VS Code.
2. Preview locally: in VS Code's terminal run `npm install` once, then `npx wrangler dev`, and open http://localhost:8787. It uses a local test database, so nothing touches real data. For sign-up, put `GROUP_CODE=test` in a file named `.dev.vars` (it's git-ignored) and use `test` as the code.
3. Happy? Open the pull request on GitHub and tap **Merge**. Cloudflare deploys `main` automatically.
