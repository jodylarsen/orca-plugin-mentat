.PHONY: release

# Bump the version on origin/main in a pull request, ask you to merge it, then tag the merge commit (src/release.ts).
release:
	node src/release-cli.ts
