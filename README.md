# Graph Paper Tic Tac Toe

Tic tac toe you can install on your phone. Play a friend online with a 4-letter game code, or pass the phone around (works offline).

**Play:** https://quintanajones.github.io/tic-tac-toe/

## How it works

- Plain HTML, CSS and JavaScript. No build step.
- Installable web app: `manifest.webmanifest` and the icons in `icons/`, with offline support from `sw.js`.
- Online games are stored in Firebase Realtime Database, with anonymous sign-in so players don't need accounts.
- `database.rules.json` holds the database security rules. Paste it into Firebase console > Realtime Database > Rules after you change it.

## Changing the app

Edit the files, bump `CACHE` in `sw.js` (for example `ttt-v2`) so installed copies pick up the change, then commit and push. GitHub Pages republishes in about a minute.

Run it locally with:

```
python -m http.server 8765 --directory .
```
