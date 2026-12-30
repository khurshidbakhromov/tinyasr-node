#!/bin/sh
# What CI runs on every platform, with the addon and dist/ already built. Not npm test: on Windows its shell does not
# expand test/*.test.mjs, which Node 20 does not do itself.
set -ex
node --version
npm ci --no-audit --no-fund
node test/setup.mjs
node --test test/*.test.mjs
node --test test/panic.mjs
node scripts/pack.mjs
node --test test/install.mjs
