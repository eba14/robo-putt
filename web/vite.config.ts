import { defineConfig } from 'vite';

// GitHub Pages serves an ordinary project repo (this one, eba14/robot-
// arm-sim) at https://eba14.github.io/robot-arm-sim/ -- a real subpath,
// not the domain root. Vite's default base ('/') is only correct for a
// root deploy (a custom domain, or a username.github.io repo itself);
// left at the default here, every asset/script reference in the built
// index.html (and this app's own BASE_URL-prefixed audio/model fetches --
// see audio.ts/main.ts) would resolve to the wrong place and 404 once
// actually deployed, despite working fine locally where dev serves from
// '/' regardless. If this repo is ever renamed, or deployed to a custom
// domain/root instead, this is the one line that needs to change.
export default defineConfig({
  base: '/robot-arm-sim/',
});
