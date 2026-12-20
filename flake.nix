{
  description = "Polytome development shell";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  };

  outputs =
    { nixpkgs, ... }:
    let
      system = "aarch64-darwin";
      pkgs = import nixpkgs { inherit system; };
      tools = [
        pkgs.nodejs_24
        pkgs.pnpm_11
        pkgs.python3
      ];
    in
    {
      devShells.${system}.default = derivation {
        name = "polytome-dev-shell";
        inherit system;
        outputs = [ "out" ];
        builder = "${pkgs.bashInteractive}/bin/bash";
        args = [
          "-c"
          ''echo "This derivation is only meant for nix develop." >&2; exit 1''
        ];
        PATH = pkgs.lib.makeBinPath tools;
      };
    };
}
