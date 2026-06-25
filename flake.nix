{
  description = "Voice to Obsidian — record, transcribe locally with faster-whisper, save to vault";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = import nixpkgs { inherit system; };

        # Python environment with everything the helper imports.
        pythonEnv = pkgs.python3.withPackages (ps: with ps; [
          faster-whisper
        ]);

        # Runtime binaries the helper shells out to. Order matters: items
        # earlier in the list win on PATH.
        runtimeDeps = with pkgs; [
          pipewire           # provides pw-record
          ffmpeg-headless    # fallback recorder
          cava               # waveform source for the panel widget
          pulseaudio         # provides pactl for default-source detection
          xdg-utils          # xdg-open for obsidian:// URI
          glib               # gsettings (config) + glib-compile-schemas
          coreutils
        ];

        # Wrapped CLI: a shell entrypoint that exports a known-good PATH
        # and then execs the Python helper. This is what gets installed
        # into ~/.local/bin (or whatever the extension's helper-path
        # setting points at).
        helper = pkgs.writeShellApplication {
          name = "voice-to-obsidian";
          runtimeInputs = runtimeDeps ++ [ pythonEnv ];
          text = ''
            exec ${pythonEnv}/bin/python ${./helper/voice_to_obsidian.py} "$@"
          '';
        };

      in {
        packages = {
          default = helper;
          voice-to-obsidian = helper;
        };

        apps.default = {
          type = "app";
          program = "${helper}/bin/voice-to-obsidian";
        };

        # `nix develop` — for hacking on the helper without installing.
        devShells.default = pkgs.mkShell {
          packages = runtimeDeps ++ [
            pythonEnv
            pkgs.python3Packages.ipython
          ];
          shellHook = ''
            echo "voice-to-obsidian dev shell"
            echo "  helper:  python helper/voice_to_obsidian.py {start|stop|toggle|status}"
            echo "  cava:    cava --version"
            echo "  pw-rec:  pw-record --version"
          '';
        };
      });
}
