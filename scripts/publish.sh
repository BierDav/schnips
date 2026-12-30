#!/usr/bin/env bash
# Build the two static binaries and publish a private multi-platform OCI image.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
test -z "$(git status --porcelain)" || { echo "Commit changes before publishing" >&2; exit 1; }
image=${IMAGE:-ghcr.io/bierdav/schnips}
revision=$(git rev-parse HEAD)
(
    cd web
    bun install --frozen-lockfile
    bun run check
    bun test
    bun run build
)
bun test cli
cargo test --locked
cargo zigbuild --locked --release --target x86_64-unknown-linux-musl --target aarch64-unknown-linux-musl
target_dir=$(cargo metadata --format-version 1 --no-deps | jq -r '.target_directory')
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/layer/web" "$stage/layer/assets/logo"
cp -r web/dist "$stage/layer/web/"
cp assets/logo/*.svg "$stage/layer/assets/logo/"
for platform in amd64 arm64; do
    case "$platform" in
        amd64) arch=x86_64 ;;
        arm64) arch=aarch64 ;;
    esac
    install -m755 "$target_dir/$arch-unknown-linux-musl/release/schnips" "$stage/layer/schnips"
    tar --sort=name --mtime=@0 --owner=0 --group=0 -cf "$stage/layer.tar" -C "$stage/layer" schnips web assets
    base="$image:layer-$revision-$platform"
    crane append --oci-empty-base -f "$stage/layer.tar" -t "$base"
    crane mutate "$base" --set-platform "linux/$platform" --user 65532:65532 \
        --entrypoint /schnips --workdir / --label "org.opencontainers.image.revision=$revision" \
        --label "org.opencontainers.image.source=https://github.com/BierDav/schnips" \
        -t "$image:$revision-$platform"
done
crane index append -m "$image:$revision-amd64" -m "$image:$revision-arm64" -t "$image:$revision"
crane digest "$image:$revision"
