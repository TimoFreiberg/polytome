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
        shellHook = ''
          case "$-" in
            *i*)
              __polytome_strip_nix_bash() {
                local __entry __new_path=""
                while IFS= read -r -d ':' __entry; do
                  if [ "$__entry" != "${pkgs.bashInteractive}/bin" ]; then
                    __new_path="''${__new_path:+$__new_path:}$__entry"
                  fi
                done <<< "$PATH:"
                export PATH="$__new_path"
                if [ -n "''${__polytome_saved_prompt_command+x}" ]; then
                  PROMPT_COMMAND="$__polytome_saved_prompt_command"
                else
                  unset PROMPT_COMMAND
                fi
                unset __polytome_saved_prompt_command
                unset -f __polytome_strip_nix_bash
              }
              if [ -n "''${PROMPT_COMMAND+x}" ]; then
                __polytome_saved_prompt_command="$PROMPT_COMMAND"
                PROMPT_COMMAND="__polytome_strip_nix_bash; $PROMPT_COMMAND"
              else
                PROMPT_COMMAND="__polytome_strip_nix_bash"
              fi
              ;;
          esac
        '';
      };
    };
}
