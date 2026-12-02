# StudyNest

StudyNest uses HTML, CSS, and vanilla JavaScript in the browser, plus a small JavaScript server. The server stores one shared notes vault in its own local SQLite file (`studynest.sqlite`); no third-party database service is used.

## Run locally

Use Node.js 24 or newer:

```powershell
node server.js
```

Open `http://localhost:3000` and enter `0489`. The server creates the SQLite file automatically. Do not open the page with `file://` for normal use.

## Use the same notes on other devices

All devices must open the **same running server URL** and enter the same code. `localhost` only works on the computer running the server. For access from anywhere, deploy this Node.js app on a server with persistent disk storage and HTTPS. Keep all notes on that one server; separate server instances have separate SQLite files.

`0489` is a weak default code. Before public hosting, set a longer code in the server environment, for example in PowerShell:

```powershell
$env:STUDYNEST_ACCESS_CODE = "choose-a-long-random-code"
node server.js
```

The server rate-limits incorrect code attempts. Use HTTPS for public access.

## Move notes from the earlier browser-only version

If you already made notes in the browser-only version, start this server and, in that same browser, open `index.html` directly once and enter the code. It will upload notes from that browser's old local storage to the shared vault. After that, use `http://localhost:3000` or your deployed server URL.

Use **Export** for a JSON backup and **Import** to add notes from a backup without replacing existing notes.

## Files

- `index.html` - page structure
- `styles.css` and `reader.css` - styles
- `app.js` - browser interface and server requests
- `server.js` - JavaScript HTTP server and local SQLite storage
