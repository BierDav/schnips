{
  lib,
  stdenvNoCC,
  bun,
  version ? "dev",
}:
stdenvNoCC.mkDerivation {
  pname = "schnips";
  inherit version;

  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./schnips.ts
      ./schnips.test.ts
    ];
  };

  nativeBuildInputs = [ bun ];
  buildPhase = ''
    runHook preBuild
    export HOME=$TMPDIR
    bun build schnips.ts --compile --bytecode --minify --outfile=schnips.bin \
      --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
      --define SCHNIPS_VERSION='"${version}"'
    runHook postBuild
  '';
  doCheck = true;
  checkPhase = ''
    runHook preCheck
    bun test
    runHook postCheck
  '';
  installPhase = ''
    runHook preInstall
    install -Dm755 schnips.bin $out/bin/schnips
    runHook postInstall
  '';
  # The Bun runtime reads bytecode from the end of the executable.
  dontStrip = true;

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    mkdir workspace
    cd workspace
    echo 'preload = ["./preload.ts"]' > bunfig.toml
    echo 'process.exit(9)' > preload.ts
    echo 'SCHNIPS_URL=http://remote.invalid' > .env
    test "$($out/bin/schnips --version)" = "${version}"
    $out/bin/schnips --help | grep -q "links list"
    status=0
    $out/bin/schnips links list 2> err || status=$?
    test "$status" = 2
    grep -q "SCHNIPS_TOKEN" err
    runHook postInstallCheck
  '';
  meta = {
    description = "Manage Schnips short links and pairing codes";
    homepage = "https://github.com/BierDav/schnips";
    mainProgram = "schnips";
    platforms = lib.platforms.unix;
  };
}
