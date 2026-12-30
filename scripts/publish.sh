#!/usr/bin/env bash
# Package the exact artifacts that passed the two native smoke tests.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
artifacts=${1:?expected a directory with dashboard, amd64 and arm64 artifacts}
image=ghcr.io/bierdav/schnips-server
revision=$(git rev-parse HEAD)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/layer/web" "$stage/layer/assets/logo"
test -s "$artifacts/dashboard/index.html"
cp -r "$artifacts/dashboard" "$stage/layer/web/dist"
cp assets/logo/*.svg "$stage/layer/assets/logo/"
for platform in amd64 arm64; do
    install -m755 "$artifacts/$platform/schnips" "$stage/layer/schnips"
    tar --sort=name --mtime=@0 --owner=0 --group=0 -cf "$stage/layer.tar" -C "$stage/layer" schnips web assets
    base="$image:layer-$revision-$platform"
    crane append --oci-empty-base -f "$stage/layer.tar" -t "$base"
    crane mutate "$base" --set-platform "linux/$platform" --user 65532:65532 \
        --entrypoint /schnips --workdir / --label "org.opencontainers.image.revision=$revision" \
        --label "org.opencontainers.image.source=https://github.com/BierDav/schnips" \
        -t "$image:sha-$revision-$platform"
done
crane index append -m "$image:sha-$revision-amd64" -m "$image:sha-$revision-arm64" -t "$image:sha-$revision"
digest=$(crane digest "$image:sha-$revision")
git fetch --quiet --depth 1 origin refs/heads/main
if [[ $(git rev-parse FETCH_HEAD) == "$revision" ]]; then
    crane tag "$image@$digest" main
    test "$(crane digest "$image:main")" = "$digest"
    echo "Published $image:main@$digest"
else
    echo "A newer commit is on main. Published only the revision tags."
fi
