MUSICBOX v44

Upload to the Musicbox repo:
  index.html and sw.js     (repo root)
  scripts/sync.mjs         (replace the existing file in the scripts folder)
No Firestore rules change. The workflow file is unchanged.

1. Upload index.html and sw.js to the root, commit.
2. Open scripts/sync.mjs on GitHub, click the pencil, replace everything with the new file, commit.
3. Reload the app twice (Settings shows "Musicbox version 44").
4. Actions tab > Collect listening > Run workflow. Open the run, then the step "Run node scripts/sync.mjs".
   Look for the lines starting "genre errors" and "genres:".

What changed: the background genre lookup no longer wastes minutes waiting when MusicBrainz is busy
(it stops after a couple of tries), skips names MusicBrainz cannot search, and prints the reason
for any failure in the log.
