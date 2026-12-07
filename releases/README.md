# Release notes

One file a release, `releases/vX.Y.Z.md`. Pushing it, new, to `main` makes the GitHub release and its tag
(`.github/workflows/release.yml`, with the workflow's own token: the release is published by github-actions, not
by a personal account). The first line, `# TITLE`, names the release; the rest is its notes. A name ending in
`-tN` is a pre-release. A version released before the workflow existed carries a line `<!-- target: SHA -->` naming
its commit (the tag goes there, the line is not shown). Run one again: Actions > Release > Run workflow, with its tag.
