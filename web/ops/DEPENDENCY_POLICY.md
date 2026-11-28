# Dependency policy

Status: active operational policy.

`next-auth@5.0.0-beta.32` is intentionally pinned because the application uses
the Auth.js v5 API with Next.js 16. It is a pre-release dependency, not a
deprecated package.

Any update must pass `src/auth.test.ts`, which covers invalid and valid
credentials, password verification, safe user projection, redirect origin
validation, JWT authorization refresh, deleted users, and session projection.
Production release also requires the browser authentication smoke suite.

Replace this exception when a stable Auth.js v5 release compatible with the
current Next.js version is available and validated.

Use the pinned Node 24 version in `.nvmrc` for local checks and CI. Keep the
PostgreSQL image ID from the CI artifact aligned across Compose, the CI jobs
and the release test harness. See [PostgreSQL operations](postgres/README.md)
for image promotion and recovery. Check the upstream release notes and verify
the restore before replacing the production database image.

CI audits the npm locks and the Python runtime and development pins. The image
job scans the exact local build IDs and the pinned PostgreSQL image for high
and critical findings using archives, with no Docker socket in the scanner.
The PR build works without the Sentry upload token. Sourcemap upload belongs
to the separate release process.

Before distributing runtime artifacts, check their actual dependency license
notices, including the FSL terms for the Sentry CLI dependency where included
and the LGPL notices for Sharp/libvips. Retain the applicable notices with the
distributed artifact.
