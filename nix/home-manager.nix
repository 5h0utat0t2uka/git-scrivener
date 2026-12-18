{ self }:
{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.programs.git-scrivener;
  allowanceArgs = lib.concatMap (allowance: [
    "--allow-secret"
    allowance
  ]);
  defaultArgs = [
    "--provider"
    cfg.provider
    "--language"
    cfg.language
  ]
  ++ lib.optionals (cfg.model != null) [
    "--model"
    cfg.model
  ]
  ++ allowanceArgs cfg.allowSecrets;

  # Match the actual worktree root, including when invoked from a subdirectory.
  # The sentinel preserves trailing newlines so a different path cannot match.
  scopedArgs = lib.optionalString (cfg.allowSecretsByRepository != { }) ''
    scrivener_root="$(
      unset "''${!OPENAI_@}" "''${!ANTHROPIC_@}"
      ${pkgs.git}/bin/git rev-parse --show-toplevel 2>/dev/null && printf .
    )" || scrivener_root=""
    # shellcheck disable=SC2016
    case "$scrivener_root" in
    ${lib.concatStringsSep "\n" (
      lib.mapAttrsToList (root: allowances: ''
        ${lib.escapeShellArg root}$'\n.') set -- ${lib.escapeShellArgs (allowanceArgs allowances)} "$@" ;;
      '') cfg.allowSecretsByRepository
    )}
    esac
  '';
in
{
  options.programs.git-scrivener = {
    enable = lib.mkEnableOption "git-scrivener commit message generation";

    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.git-scrivener;
      defaultText = lib.literalExpression "inputs.git-scrivener.packages.\${pkgs.stdenv.hostPlatform.system}.git-scrivener";
      description = ''
        Package providing bin/git-scrivener. The default uses this flake's
        pinned package. A custom package may supply runtime credentials.
      '';
    };

    provider = lib.mkOption {
      type = lib.types.enum [
        "openai"
        "anthropic"
      ];
      default = "openai";
      description = "Default API provider. May be overridden with --provider.";
    };

    language = lib.mkOption {
      type = lib.types.enum [
        "en"
        "ja"
      ];
      default = "en";
      description = "Default commit message language. May be overridden with --language.";
    };

    model = lib.mkOption {
      type = lib.types.nullOr (
        lib.types.addCheck lib.types.str (
          value: builtins.match "[^[:space:]](.*[^[:space:]])?" value != null
        )
      );
      default = null;
      example = "gpt-6-luna";
      description = ''
        Default model identifier, without surrounding whitespace. Null uses
        the CLI's default model for the selected provider.
        May be overridden with --model.
      '';
    };

    allowSecrets = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      example = [ "generic-password:pnpm-lock.yaml" ];
      description = ''
        Global exceptions for every repository. Prefer allowSecretsByRepository.
        Specify RULE:PATH pairs with exact repository-relative
        file paths. These files are still sent to the selected API provider.
        Each entry is passed as --allow-secret and validated by the CLI.
        Additional --allow-secret arguments append to this list.
      '';
    };

    allowSecretsByRepository = lib.mkOption {
      type = lib.types.attrsOf (lib.types.listOf lib.types.str);
      default = { };
      example = {
        "/home/me/work/project" = [ "generic-password:pnpm-lock.yaml" ];
      };
      description = ''
        Additional RULE:PATH exceptions keyed by the exact absolute worktree
        root returned by git rev-parse --show-toplevel. No glob expansion.
        Matching content is still sent to the selected API provider.
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = lib.all (root: builtins.match "/[^[:cntrl:]]*" root != null) (
          builtins.attrNames cfg.allowSecretsByRepository
        );
        message = "git-scrivener repository allowances require absolute paths without control characters.";
      }
    ];

    home.packages = [
      (pkgs.writeShellApplication {
        name = "git-scrivener";
        text = ''
          ${scopedArgs}
          # Nix-escaped settings are literal arguments, never shell expressions.
          # shellcheck disable=SC2016
          exec ${lib.escapeShellArg (lib.getExe' cfg.package "git-scrivener")} ${lib.escapeShellArgs defaultArgs} "$@"
        '';
      })
    ];
  };
}
