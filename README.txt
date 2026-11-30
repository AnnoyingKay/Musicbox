MUSICBOX v45

Upload to the Musicbox repo:
  index.html and sw.js                (repo root)
  scripts/sync.mjs                    (replace the existing file in the scripts folder)
  .github/workflows/listening.yml     (replace the existing file in .github/workflows)
No Firestore rules change.

1. Upload index.html and sw.js to the root, commit.
2. Open scripts/sync.mjs on GitHub, pencil, replace everything, commit. Same for .github/workflows/listening.yml.
3. Reload the app twice (Settings shows "Musicbox version 45").
4. Actions tab > Collect listening > Run workflow. In the step "Run node scripts/sync.mjs" look for
   "genre sources answered" and "genres:".

OPTIONAL, recommended (much better artist genres): a free Last.fm key.
  a. Go to https://www.last.fm/api/account/create, sign in, fill the form (any name, any description),
     and copy the "API key".
  b. GitHub, Musicbox repo: Settings > Secrets and variables > Actions > New repository secret.
     Name: LASTFM_KEY   Secret: the key. Save.
  Without it the job still works, using MusicBrainz, Apple (artists) and Deezer (albums).

What changed: the background genre lookup now tries several sources in turn (Spotify, Last.fm if you add
the key, MusicBrainz, Apple for artists, Deezer for albums). A source that keeps failing is skipped for
the rest of the run, so MusicBrainz being blocked no longer stops the job.
