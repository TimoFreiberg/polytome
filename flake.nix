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
                case "$PATH" in
                  "${pkgs.bashInteractive}/bin:"*)
                    export PATH="''${PATH#${pkgs.bashInteractive}/bin:}"
                    ;;
                  "${pkgs.bashInteractive}/bin")
                    export PATH=""
                    ;;
                esac
                unset PROMPT_COMMAND
                if [ -n "''${__polytome_saved_prompt_command+x}" ]; then
                  eval "''${__polytome_saved_prompt_command/declare /declare -g }"
                fi
                unset __polytome_saved_prompt_command
                unset -f __polytome_strip_nix_bash
              }
              if __polytome_saved_prompt_command="$(declare -p PROMPT_COMMAND 2>/dev/null)"; then
                if [[ $__polytome_saved_prompt_command == declare\ -*a*\ * ]]; then
                  PROMPT_COMMAND=(__polytome_strip_nix_bash "''${PROMPT_COMMAND[@]}")
                else
                  PROMPT_COMMAND="__polytome_strip_nix_bash''${PROMPT_COMMAND:+; $PROMPT_COMMAND}"
                fi
              else
                unset __polytome_saved_prompt_command
                PROMPT_COMMAND="__polytome_strip_nix_bash"
              fi
              ;;
          esac
        '';
      };
    };
}
