MUSICBOX v43

Upload to the Musicbox repo:
  index.html                          (repo root)
  sw.js                               (repo root)
  scripts/sync.mjs                    (replace the existing file in the scripts folder)
  .github/workflows/listening.yml     (replace the existing file in .github/workflows)
No Firestore rules change.

1. GitHub, Musicbox repo: upload index.html and sw.js to the root, commit.
2. Open scripts/sync.mjs on GitHub, click the pencil, replace everything with the new file, commit.
3. Open .github/workflows/listening.yml, same again.
4. Open https://annoyingkay.github.io/Musicbox/ and reload twice.
   Settings should show "Musicbox version 43".
5. To start it straight away: Actions tab > Collect listening > Run workflow.

What changed: the background job now also looks up genres for artists and albums (Spotify first, then
MusicBrainz) at about 100 artists per run, most played first, so it works with the app closed.
It needs "Collect plays in the background" to be turned on (it is for both of you).
The job keys now match the app exactly (The, accents, brackets and album editions).
