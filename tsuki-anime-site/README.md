# Tsuki Anime (self-hosted)

An English anime site with a night-sky anime background. You upload anime and full movies of **any size**; visitors browse the poster grid, search, and watch in the built-in player (seeking works, even in a 3-hour movie).

No installs besides Node.js. The server has no dependencies.

## Run it

1. Install Node.js 18 or newer from https://nodejs.org (the "LTS" version).
2. Unzip this folder.
3. Open `start.bat` (Windows) or `start.sh` (Mac/Linux) in a text editor and change `change-this-password` to your own password.
4. Double-click `start.bat` (Windows), or run `./start.sh` in a terminal (Mac/Linux).
5. Open http://localhost:3000 in your browser.

The terminal also prints an "On your network" address. Phones and laptops on the same Wi-Fi can open it.

## Upload a movie

1. Click **Admin login** and enter your password.
2. Click **Upload**. Enter a title, pick a cover image and the video file.
3. For a movie, set "Video title" to "Full movie". For a series, upload episode 1 here and add the rest from the title's page with **Add another video**.

Keep the browser tab open until the progress bar finishes. If the upload is on the same computer as the server, it is fast. Over the internet it takes as long as your upload speed allows.

## Video format

Browsers play **MP4 with H.264 video and AAC audio** best. WebM also works. MKV, AVI or other files may show "Your browser cannot play this file". Convert them with HandBrake (free), or with ffmpeg:

    ffmpeg -i movie.mkv -c:v libx264 -crf 22 -preset medium -c:a aac -movflags +faststart movie.mp4

`-movflags +faststart` makes the movie start playing quickly.

## Settings

Set these before starting (the start scripts show how):

| Setting | Meaning | Default |
| --- | --- | --- |
| `ADMIN_PASSWORD` | Password for uploading and deleting | `changeme` |
| `PORT` | Port number | `3000` |
| `MAX_UPLOAD_GB` | Largest single file | `20` |
| `DATA_DIR` | Where videos and the library are stored | `./data` |

## Where things are stored

Everything is in the `data` folder: `data/media` holds the videos and covers, `data/library.json` holds titles and descriptions. To back up or move the site, copy the whole folder.

## Letting people outside your home network watch

The site runs on the computer where you start it, so that computer must stay on. To share it over the internet you can:

- Rent a small VPS (DigitalOcean, Hetzner, and similar), copy this folder there, and run `node server.js`. Put it behind a domain and HTTPS (Caddy is the easiest). Make sure the VPS has enough disk space for your movies.
- Or use a free tunnel such as Cloudflare Tunnel to expose your own computer temporarily.

Always set your own `ADMIN_PASSWORD` before sharing. Anyone can watch; only the password holder can upload or delete. After 8 wrong passwords, an address is blocked for ten minutes.

## Only upload what you have the rights to

Upload your own work, or films and anime you are licensed to share.
