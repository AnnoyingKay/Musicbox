MUSICBOX v42

Upload to the Musicbox repo (root): index.html, sw.js
Nothing else changed. No Firestore rules change.

1. GitHub, Musicbox repo: Add file > Upload files, drop index.html and sw.js, commit.
2. Open https://annoyingkay.github.io/Musicbox/ and reload twice.
   Settings should show "Musicbox version 42".

What changed: genre lookups no longer try to save an artist with an empty name key (which could make
every save fail), and if a save or a read fails, the message now says so with the reason.
