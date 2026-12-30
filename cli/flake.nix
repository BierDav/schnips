{
  description = "Schnips CLI";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    {
      packages = nixpkgs.lib.genAttrs [ "aarch64-darwin" "x86_64-linux" "aarch64-linux" ] (system: rec {
        schnips = nixpkgs.legacyPackages.${system}.callPackage ./package.nix {
          version = self.shortRev or self.lastModifiedDate or "dev";
        };
        default = schnips;
      });
    };
}
