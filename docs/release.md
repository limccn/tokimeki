# Release guide (0.1.x)

This repository publishes two npm packages and deploys one private Worker:

| Package | Visibility | Publish? |
|---|---|---|
| `@limccn/tokimeki` | public CLI | yes |
| `@limccn/tokimeki-protocol` | public library | yes, before the CLI |
| `@limccn/tokimeki-relay` | private Worker | no; deploy via Wrangler |

Releases are published from GitHub Actions when a PR containing an untagged
version bump is merged into `main` (or when a `v<version>` tag is pushed
directly). The same workflow verifies the release, publishes to npmjs and
GitHub Packages, and creates the `v<version>` tag and GitHub Release.

## Versioning

- Current release: `0.1.16` (`v0.1.16` tag).
- The root `package.json` and every workspace `package.json`
  (`packages/protocol`, `packages/cli`, `packages/relay`,
  `packages/onboarding-site`) must use the same version.
- The CLI and relay dependencies on `@limccn/tokimeki-protocol` are exact
  versions (`0.1.16`), so protocol is published first.
- Use the version helper instead of editing versions by hand:

  ```bash
  npm run release:bump -- 0.1.16   # root + workspaces + exact deps + lockfile
  npm run release:check -- 0.1.16  # same checks the release workflow runs
  ```

## Release flow (automated)

1. Pick the next patch version for a rolling release (for example `0.1.16`).
2. Run `npm run release:bump -- 0.1.16`.
3. Move the `[Unreleased]` entries in `CHANGELOG.md` into a dated
   `## [0.1.16] - YYYY-MM-DD` section and update the compare/release links.
4. Update current-release references in `README.md`, `README.zh-CN.md`,
   `CLAUDE.md`, and any other docs that name the current version.
5. Run the [pre-flight](#pre-flight-local) checks.
6. Commit the release prep on `develop` (for example `chore(release): v0.1.16`)
   and open a PR into `main`.
7. After CI passes and maintainer approves, merge the PR into `main` (preferred)
   or push an annotated `v<version>` tag:

   ```bash
   # Preferred: merge release PR into main (release.yml detects the untagged
   # package.json version, verifies, publishes, and creates tag + Release).
   # Manual tag fallback:
   git tag -a v0.1.16 -m "tokimeki 0.1.16"
   git push origin v0.1.16
   ```

   Non-release PRs merged into `main` (whose `package.json` version is already
   tagged) are cleanly skipped by the `detect` job.

8. `.github/workflows/release.yml` runs automatically:
   - detects whether the pushed `main` commit introduces an untagged version
     (or was triggered by a `v*` tag push);
   - verifies the tag matches every package version and the lockfile;
   - runs `check:skills`, `npm audit --omit=dev`, lockfile sync check, lint,
     typecheck, relay typecheck, unit tests, relay tests, build, `build:site`,
     both Wrangler dry-runs, and `npm pack --dry-run`;
   - publishes `@limccn/tokimeki-protocol` then `@limccn/tokimeki` to npmjs
     with provenance;
   - publishes the same packages in the same order to GitHub Packages;
   - creates the `v<version>` tag (for PR merges) and GitHub Release with
     generated notes.
9. Verify the result:

   ```bash
   npm view @limccn/tokimeki-protocol version
   npm view @limccn/tokimeki version
   gh release view v0.1.16
   ```

   Also check the Actions run and the GitHub Packages pages.

   For a live end-to-end check of the published CLI (not the local build),
   install it into a clean directory and point the e2e harness at it:

   ```bash
   npm install --prefix /tmp/tokimeki-e2e @limccn/tokimeki@0.1.16 \
     --@limccn:registry=https://registry.npmjs.org
   E2E_CLI_ENTRY=/tmp/tokimeki-e2e/node_modules/@limccn/tokimeki/dist/index.js \
     E2E_P2P_MODE=off \
     TOKIMEKI_RELAY_URL=ws://127.0.0.1:8787 \
     TOKIMEKI_MASTER_TOKEN=<dev master token> \
     node scripts/e2e/live-e2e.mjs
   ```

   `E2E_CLI_ENTRY` defaults to `packages/cli/dist/index.js` and also works
   with `scripts/e2e/host-relay-reconnect.mjs` and
   `scripts/e2e/v1.4-onboarding-e2e.mjs`. Repeat the run with
   `REQUIRE_P2P=1 E2E_P2P_MODE=auto` for the P2P data path and with
   `E2E_P2P_MODE=off E2E_FLOW_CONTROL=1 E2E_SECRET_CHECK=1` for relay flow
   control and PTY secret isolation. The `--@limccn:registry` flag is needed
   when the machine's npm user config maps the `@limccn` scope to GitHub
   Packages.

## One-time GitHub setup

- Add an `NPM_TOKEN` repository secret
  (Settings → Secrets and variables → Actions):
  - npm **granular access token** with read/write access to the `@limccn`
    scope and **2FA bypass** enabled for CI;
  - the token is only used by the release workflow, never committed or
    printed.
- GitHub Packages uses the automatic `GITHUB_TOKEN`; the publish job grants
  `packages: write`. No extra secret is needed for the GitHub Packages mirror.
- Optional: npm Trusted Publishing can replace `NPM_TOKEN` later by
  configuring each package's trusted publisher for this repository and
  `release.yml`; the tag-triggered flow stays the same. The workflow currently
  implements the `NPM_TOKEN` path.

## Pre-flight (local)

```bash
npm run release:check -- 0.1.16
npm ci
npm install --package-lock-only --ignore-scripts
git diff --exit-code -- package-lock.json
npm run build
npm run build:site
npm run typecheck
npm run typecheck:relay
npm run lint
npm test
npm run test:relay
npx wrangler deploy --dry-run
npx wrangler deploy --dry-run --config packages/relay/wrangler.jsonc
```

Verify package contents (no `.env`, tests, `.trellis`, or real secrets):

```bash
npm pack --dry-run --workspace @limccn/tokimeki-protocol
npm pack --dry-run --workspace @limccn/tokimeki
```

## Manual fallback

Use this only when GitHub Actions is unavailable and a maintainer explicitly
approves bypassing the workflow.

```bash
npm login                       # account with @limccn scope access
npm publish --workspace @limccn/tokimeki-protocol --access public
npm publish --workspace @limccn/tokimeki --access public
```

If the account requires 2FA for writes, pass a fresh one-time code:

```bash
npm publish --workspace @limccn/tokimeki-protocol --access public --otp=<code>
npm publish --workspace @limccn/tokimeki --access public --otp=<code>
```

GitHub Packages mirror:

```bash
npm config set @limccn:registry https://npm.pkg.github.com
npm config set //npm.pkg.github.com/:_authToken "$GITHUB_TOKEN"

npm publish --workspace @limccn/tokimeki-protocol \
  --registry=https://npm.pkg.github.com --access public
npm publish --workspace @limccn/tokimeki \
  --registry=https://npm.pkg.github.com --access public
```

GitHub Packages uses the same scoped names and requires an authenticated
GitHub token with `write:packages` (classic PAT) or `packages: write` for
`GITHUB_TOKEN`. Public npm remains the primary install path; GitHub Packages
requires GitHub auth even for public packages.

## Tag and GitHub Release (manual fallback)

```bash
git tag -a v0.1.13 -m "tokimeki 0.1.13"
git push origin v0.1.13

gh release create v0.1.13 \
  --title "tokimeki 0.1.13" \
  --generate-notes
```

Or create the release in the GitHub UI. The README npm badge and release link
resolve after the packages and release exist.

Do not run `npm publish`, create tags, or deploy production without explicit
maintainer approval.

## Relay release

The relay is versioned with the repo but deployed separately:

```bash
# Open-source / workers.dev default
npm run deploy

# Maintainer production config (custom domain)
npm run deploy:prod
```

Set Worker secrets before deploying:

```bash
npx wrangler secret put TOKIMEKI_MASTER_TOKEN
# optional: TOKIMEKI_COTURN_SECRET, TOKIMEKI_TURN_API_TOKEN, TOKIMEKI_TURN_CREDENTIAL
```

Verify with `curl https://<relay>/healthz` and a local `scripts/e2e/live-e2e.mjs`
run. See [deploy-cloudflare.md](deploy-cloudflare.md) and
[deployment.md](deployment.md).

## Rollback

- npm: published versions are immutable; prefer publishing a fixed `0.1.x`
  version instead of unpublishing.
- If all four publishes succeeded but only the GitHub Release step failed,
  create the release manually with `gh release create` (see above).
- If only one registry/repository received a package, publish a new patch
  version rather than reusing the version; record the gap in the changelog.
- Worker: `npx wrangler deployments list` + `npx wrangler rollback <version-id>`,
  or redeploy the previous git revision. Durable Object storage is not rolled
  back by a Worker rollback.
