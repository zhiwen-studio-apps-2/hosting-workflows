# HERE Studio workflows

The build and deploy pipeline for apps that HERE Studio hosts in git. Every Studio app repository has a thin caller, `.github/workflows/deploy.yml`, that calls the reusable workflow in this repository at a major tag. This repository is the pipeline's only source.

Apps don't call this repository directly. A private reusable workflow can only be called from its own organization or enterprise, so each release is copied to `hosting-workflows` in the Studio apps organization (the value of `APP_STUDIO_GITHUB_ORG`), and apps call that copy:

```yaml
jobs:
  deploy:
    uses: {studio-apps-org}/hosting-workflows/.github/workflows/deploy.yml@v1
```

The caller owns the triggers (`push` to `main` and `studio/sessions/**`, and `workflow_dispatch`, which Studio uses to remove a deleted app's sites), the permission cap (`contents: write`, `id-token: write`) and the concurrency group. The caller's template lives in `openfin-direct`, in `packages/app-studio-service/templates/here-hosted/`.

## What is in this repository

| Path | Purpose |
| --- | --- |
| `.github/workflows/deploy.yml` | The reusable workflow (`on: workflow_call`). Released. |
| `.github/actions/deploy-site/action.yml` | Composite action. Every cloud-specific step: AWS credentials, the S3 upload or removal, and the CloudFront invalidation. Released. |
| `.github/workflows/ci.yml` | This repository's CI. Not released. |
| `scripts/check-workflow.mjs` | The structural check CI runs on the released files. |
| `scripts/release-copy.mjs` | Writes a release as it must appear in `hosting-workflows`. |
| `scripts/e2e.mjs` | The end-to-end test against a test app. |
| `test/` | `node --test` tests for the structural check and the release copy. |

## The pipeline

The workflow sets `permissions: {}`, and each job asks only for what it needs. It sets no concurrency: the caller does, and the same group in both would deadlock the run.

| Job | Runs when | Permissions | Environment | What it does |
| --- | --- | --- | --- | --- |
| `build` | pushes only | `contents: read` | none | Checks out the app with `persist-credentials: false`, sets up Node from `package.json` `engines.node`, runs `setup`, `install` and `build` from `template.json` with `APP_BASE_URL=/`, and uploads the `output` directory as the `site` artifact. If the lockfile named in `template.json` changed, it uploads it as the `lockfile` artifact. |
| `deploy` | pushes to `main` and `studio/sessions/**` only | `contents: read`, `id-token: write` | `production` for `main`, `preview` for session branches | Downloads `site`, then runs `deploy-site` with target `live/{siteId}` for `main` or `preview/{siteId}` for a session branch. Any other ref deploys nothing. |
| `remove` | dispatches on `main` and `studio/sessions/**` only | `id-token: write` | as for `deploy` | Runs `deploy-site` with `mode: remove` and the same target as `deploy`. Studio dispatches it on each branch that has a site when the app is deleted, waits for it, and archives the repository only after it succeeds. |
| `lockfile` | session branches, when the build uploaded a lockfile | `contents: write` | none | Commits the one file through the Git Data API on top of the built commit (`github.sha`) and moves the branch without forcing. If the branch moved meanwhile, it logs a warning and succeeds: the newer commit's run commits its own lockfile. |

Rules that keep the deploy role away from app code:

- Only `build` runs code from the app repository: its build config, plugins and install scripts. It never holds the deploy role, an environment, or a secret. Never add secrets to it, npm registry tokens included: the build inlines env vars into a public bundle.
- `deploy` and `remove` check nothing out from the app repository, run no script of their own, set up no toolchain and use no actions cache, which the build could poison. `deploy` reads only the build artifact; `remove` reads nothing.
- `lockfile` runs no repository code. It checks the lockfile path again (relative, no hidden segment, no `..`, so never `.github/`, and a known lockfile name, so never a Studio-managed file) and requires it to equal the `lockfile` that `template.json` declares at the built commit.
- The OIDC subject of the `deploy` and `remove` jobs names the calling app repository and its environment, `repo:{org}@{orgId}/studio-*:environment:preview|production`, where `{orgId}` is the organization's numeric ID. That is what the deploy role trusts. The Studio apps organization must use an OIDC subject that includes the owner ID: with a subject that names the organization only, the deploy role can't be assumed.
- Nothing calls back into Studio. Studio polls GitHub for the run of its commit.

`deploy-site` syncs the build output to `s3://{bucket}/{target}/` with `--delete`, gives every uploaded object `Cache-Control: no-cache`, and invalidates `/{target}/*`, the cache key after the CDN's host rewrite. CloudFront caches until the invalidation, and `no-cache` makes browsers revalidate, so a new build shows on the next load. With `mode: remove`, it deletes everything under `s3://{bucket}/{target}/` and invalidates the same path.

## Build contract for v1

This is what the `v1` workflow expects from an app repository. Changing it is a breaking change (see Releases).

- `template.json` at the repository root declares:
  - `setup` (optional): run first, for example `corepack enable`;
  - `install`: for example `pnpm install --no-frozen-lockfile --ignore-scripts`;
  - `build`: for example `pnpm build`;
  - `output`: the directory to publish, relative, with no hidden segment;
  - `lockfile` (optional): the lockfile's path, relative, with no hidden segment, and named `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock` or `bun.lockb`.

  The build job runs `setup`, `install` and `build` in that order, each with `bash -e -c`.
- `package.json` declares the Node version in `engines.node`. Only `engines.node` is read: `volta` and `devEngines` are ignored.
- The build config uses `APP_BASE_URL` as the asset base. HERE hosting sets it to `/`, because each app is at the root of its own origin.
- The `output` directory has `index.html` and `connectors.js` at its root, and every page loads `<script src="/connectors.js"></script>`. The template's toolchain copies `public/` there, and its `index.html` has the tag. The pipeline publishes the output as it is and checks neither.
- Symbolic links in the `output` directory are not published: `deploy-site` syncs with `--no-follow-symlinks`.
- Hidden files and directories in the `output` directory, for example `.well-known/`, are not published, because `upload-artifact` leaves them out of the `site` artifact.
- The build gets no environment variable other than `APP_BASE_URL`, and no secrets. Anything the build reads ends up in a public bundle. Apps reach secrets at runtime through connectors.
- `.github/` and `public/connectors.js` belong to HERE Studio, which replaces them when it saves the app.
- The lockfile is updated by CI: the install isn't frozen, and the `lockfile` job commits the result on session branches.

## Variables

A called workflow sees its caller's variables, so neither workflow repository holds any. The site name is a repository variable, which Studio sets when it creates the repository. The hosting values are organization variables of the Studio apps organization, set once at GitHub setup from the hosting stack's outputs with access for every repository in the organization, so Studio never holds them. One Studio apps organization serves one HERE environment.

| Variable | Level | Used by | Value |
| --- | --- | --- | --- |
| `APP_STUDIO_SITE_ID` | repository | `deploy`, `remove` | The app's site name, such as `brave-otter-k7m2q9`. The target is `preview/{siteId}` or `live/{siteId}`. Branch names are never parsed. |
| `APP_STUDIO_HOSTING_BUCKET` | organization | `deploy-site` | The hosting bucket. |
| `APP_STUDIO_HOSTING_DISTRIBUTION_ID` | organization | `deploy-site` | The hosting distribution. |
| `APP_STUDIO_HOSTING_DEPLOY_ROLE_ARN` | organization | `deploy-site` | The deploy role. |
| `APP_STUDIO_HOSTING_REGION` | organization | `deploy-site` | The bucket's region. |

A repository variable overrides an organization variable of the same name, so app repositories must not set the hosting values. The workflow needs no hosting domain: it invalidates by path.

## Environments

Each app repository has two environments, which Studio creates:

- `preview`, used by the `deploy` and `remove` jobs for `studio/sessions/**`;
- `production`, used by the `deploy` and `remove` jobs for `main`.

The deploy role's trust names these environments, so the job must run in them.

## Organization reference in the released copy

GitHub needs a literal owner in `uses:`, and an action can't be referenced relative to the reusable workflow that calls it: `uses: ./…` would resolve in the app's workspace, and the `deploy` job checks nothing out. So the `deploy` and `remove` jobs name their action with a placeholder owner:

```yaml
- uses: __APP_STUDIO_GITHUB_ORG__/hosting-workflows/.github/actions/deploy-site@v1
```

`scripts/release-copy.mjs` replaces `__APP_STUDIO_GITHUB_ORG__` with the Studio apps organization in the copy's `.github/` files when it writes the release copy. The copy's README is this file, unchanged. The placeholder is not a valid GitHub login (it has underscores), so a copy that skipped the rewrite fails to resolve its actions rather than running someone else's. Studio's caller template uses the same placeholder for the same organization.

The action is referenced at the workflow's major tag, so a workflow and its action always come from the same release. The structural check enforces that the reference uses `@v{major}` from `package.json` `version`.

As a consequence, a release commit in `hosting-workflows` differs from the tagged commit here by that one substitution.

## Releases

- Tag each release here with its full version (`v1.0.0`, `v1.1.0`), matching `package.json` `version`.
- Fixes, security fixes included, ship by moving the major tag `v1` to the new release. Every app picks them up on its next run, with no change to its repository and no Studio release.
- A breaking change ships as a new major (`v2`): for example a new caller input, a new required variable, a changed trigger, or a change to the build contract. Release `v2` first. Then a PR in `openfin-direct` points the template's caller at `v2`, together with `AGENTS.md` and the Studio prompt lines that state the contract. Studio moves each app's caller to `v2` on its next edit.
- Moving `v1` changes every app at once, in every HERE environment that shares the Studio apps organization. Release to a stage organization first when one exists, and let the end-to-end test pass before moving `v1`.

Release steps (manual in this phase), for version `1.2.0`:

1. Merge the release PR here, with `package.json` `version` `1.2.0`, after CI passes. Tag the merge commit `v1.2.0`.
2. In a checkout of `{studio-apps-org}/hosting-workflows` at its latest release, with `here-studio-workflows` checked out at `v1.2.0`:

   ```sh
   node /path/to/here-studio-workflows/scripts/release-copy.mjs --org {studio-apps-org} --out .
   git add -A
   git commit -m "Release v1.2.0 from here-studio-workflows $(git -C /path/to/here-studio-workflows rev-parse v1.2.0)"
   git tag v1.2.0
   git push origin v1.2.0
   ```

3. Check the release from a stage organization's test app if there is one, then move the major tag:

   ```sh
   git tag -f v1 v1.2.0
   git push -f origin v1
   ```

Only tags are pushed to the copy; apps resolve `@v1` from the tag.

The copy is private, and its Actions access setting lets repositories in the organization call its workflows and use its actions. Rulesets block direct pushes to its default branch and let only release maintainers create or move `v*` tags, so it holds nothing but releases. The first `v1` must exist before a new Studio app can build.

## Actions allow-list

If the Studio apps organization restricts which actions may run, allow these, pinned to the SHAs below, plus `{studio-apps-org}/hosting-workflows/*`:

| Action | Version | Commit SHA | Used in |
| --- | --- | --- | --- |
| `actions/checkout` | v7.0.1 | `3d3c42e5aac5ba805825da76410c181273ba90b1` | `build` |
| `actions/setup-node` | v7.1.0 | `949feb2413d6458794dcd2491c4babbbce0c15c1` | `build` |
| `actions/upload-artifact` | v7.0.2 | `cf430e030ddbb5b0abf93d22962f4752f3646cd9` | `build` |
| `actions/download-artifact` | v8.0.2 | `9000827ccba6bdab643e8b6fd33ac0654aef8333` | `deploy`, `lockfile` |
| `aws-actions/configure-aws-credentials` | v6.3.1 | `45666896f5d8e0f10ae255413f3a4cdd03bdc8f5` | `deploy-site` |

The workflow also uses `jq`, `gh`, `git` and the `aws` CLI from the `ubuntu-latest` runner image.

## AWS authentication

`deploy-site` assumes the deploy role through GitHub OIDC with `aws-actions/configure-aws-credentials`, pinned to a commit SHA, with `role-to-assume` from `APP_STUDIO_HOSTING_DEPLOY_ROLE_ARN` and `aws-region` from `APP_STUDIO_HOSTING_REGION`. No access key is stored anywhere.

The alternative is `openfin/here-actions-aws-auth`, which other HERE workflows use. It is private to the `openfin` organization, so the Studio apps organization can use it only if it joins the same enterprise, or with a vendored copy. That choice is an open question. Switching is a change to `deploy-site/action.yml` only. Being in the same enterprise would also let apps call this repository directly as an internal repository, which would remove the `hosting-workflows` copy.

## CI

`.github/workflows/ci.yml` runs on every PR and on `main`:

- **lint:** `actionlint` 1.7.12 (checksum-verified download, with the runner's `shellcheck`) on every workflow.
- **test:** `npm ci --ignore-scripts`, then `npm test` (`node --test test/*.test.mjs`) and `npm run check` (`scripts/check-workflow.mjs`), which checks that:
  - every action is pinned to a full commit SHA, except `deploy-site` from `hosting-workflows` at the workflow's own major tag;
  - the build job reads `setup`, `install`, `build`, `output` and `lockfile` from `template.json` and the Node version from `engines.node`, and no released file names a build tool;
  - only `deploy` and `remove` have `id-token: write`, and `remove` has nothing else; `build` has only `contents: read`, no environment, no variables or secrets, `APP_BASE_URL=/` as its only env, `persist-credentials: false`, and no package manager cache;
  - by evaluating the routing expressions: `main` deploys `live/{uuid}` in `production`, a session branch deploys `preview/{uuid}` in `preview`, any other ref deploys nothing, and the lockfile job runs only on session branches whose build changed the lockfile; a dispatch builds nothing, removes `live/{siteId}` in `production` from `main` and `preview/{siteId}` in `preview` from a session branch, and removes nothing from any other ref;
  - `deploy` has no checkout, toolchain, cache or script, and calls `deploy-site` from `hosting-workflows` at the same major tag; `remove` only calls `deploy-site` with `mode: remove`;
  - both `build` and `lockfile` accept only the known lockfile names;
  - no `run:` script, in the workflow or `deploy-site`, contains an expression: every value comes through env;
  - AWS appears only in `deploy-site/action.yml`, which syncs with `--delete`, `no-cache` and `--no-follow-symlinks`, removes recursively in remove mode, and invalidates `/{target}/*`;
  - there is no concurrency, no input, no secret, no `APP_STUDIO_HOSTING_DOMAIN`, and no HTTP call.
- **e2e:** runs this commit's workflow from a test app and checks that the test app's preview host serves it. See below.

Run the same checks locally with Node 20 or later:

```sh
npm ci --ignore-scripts
npm test
npm run check
actionlint
```

### End-to-end test

The `e2e` job runs `scripts/e2e.mjs`, which:

1. writes this commit's release copy, with `--ref e2e-{run}`, to an `e2e-{run}` branch of `hosting-workflows` in the test organization;
2. points the test app's caller at that branch and pushes it to the test app's session branch, with a marker file `public/e2e.txt`;
3. waits for the test app's run for that commit, which must succeed;
4. fetches `https://{siteId}-preview.{domain}/e2e.txt` and `/`, which must serve the marker and a page that loads `/connectors.js`;
5. deletes the `e2e-{run}` branch.

It needs, in this repository's settings:

| Name | Kind | Value |
| --- | --- | --- |
| `E2E_ORG` | variable | A test organization, not the production Studio apps organization. The job is skipped when it is empty. |
| `E2E_APP_REPO` | variable | A `studio-{siteId}` repository in it, created from the `here-hosted` template, with a `studio/sessions/{uuid}` branch, the `preview` environment and `APP_STUDIO_SITE_ID`. The test organization's hosting variables point at a test hosting stack. |
| `E2E_SESSION_UUID` | variable | That `{uuid}`. |
| `E2E_SITE_ID` | variable | That `{siteId}`. |
| `E2E_HOSTING_DOMAIN` | variable | The test hosting stack's domain. |
| `E2E_GITHUB_TOKEN` | secret | A token for the test organization with Contents and Workflows read and write on `hosting-workflows` and the test app, and Actions read on the test app. |

The test organization's `hosting-workflows` must exist, allow calls from repositories in the organization, and let the token create and delete `e2e-*` branches. The step is skipped with a notice when the secret isn't available, for example on pull requests from forks. Runs are serialized because they share the test app.
