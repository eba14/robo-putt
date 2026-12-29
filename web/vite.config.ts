import { defineConfig } from 'vite';

// GitHub Pages serves an ordinary project repo at
// https://eba14.github.io/robo-putt/ -- a real subpath, not the domain
// root. Vite's default base ('/') is only correct for a root deploy (a
// custom domain, or a username.github.io repo itself); left at the
// default here, every asset/script reference in the built index.html
// (and this app's own BASE_URL-prefixed audio/model fetches -- see
// audio.ts/main.ts) would resolve to the wrong place and 404 once
// actually deployed, despite working fine locally where dev serves from
// '/' regardless. Updated from the repo's original name (robot-arm-sim,
// renamed to robo-putt) -- GitHub's own redirect keeps git push/fetch
// working against the old remote URL, but it does NOT rewrite this
// string; if the repo is ever renamed again, or deployed to a custom
// domain/root instead, this is the one line that needs to change.
export default defineConfig({
  base: '/robo-putt/',
});
