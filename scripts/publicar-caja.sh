#!/bin/sh
# Build the site from the checked-out commit only. Never package local secrets or caches.
set -eu
cd "$(git rev-parse --show-toplevel)"
project='610bb980-0404-4082-95c3-cbde63dd8147'
mode=${1:-publish}
case "$mode" in
    publish|--check) ;;
    *) echo 'Uso: sh scripts/publicar-caja.sh [--check]' >&2; exit 2 ;;
esac
tmp=$(mktemp -d "${TMPDIR:-/tmp}/cobo-publicar.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
mkdir "$tmp/sitio"
git archive --format=tar HEAD:apps/landing app assets email lib pwa \
    scripts/prepare.mjs scripts/prepare-pwa.mjs index.html styles.css next.config.mjs \
    package.json package-lock.json > "$tmp/sitio.tar"
tar -xf "$tmp/sitio.tar" -C "$tmp/sitio"
echo "CoBo · $(git rev-parse --short HEAD)"
if [ "$mode" = '--check' ]; then
    cd "$tmp/sitio"
    env -u VOLCANO_GITHUB_RELEASES_URL -u VOLCANO_CLI_RELEASES_URL npm ci --omit=dev --no-fund --no-audit
    env -u VOLCANO_GITHUB_RELEASES_URL -u VOLCANO_CLI_RELEASES_URL npm run build
    test -f public/app/index.html
    test -f public/app/sw.js
    test -f .next/server/app/woocommerce/callback/route.js
    grep -q 'woocommerce-connect' public/app/app-*.js
    grep -q 'multiStore' public/app/app-*.js
    echo 'Compilación verificada. No se hizo ninguna publicación.'
    exit 0
fi
# Volcano 0.74 selects the project with `use`; frontend commands have no --project flag.
# This existing cobo frontend serves www.cobo.run. Preserve legacy recovery and
# the isolated merchant auth/application selections explicitly; do not
# recreate the frontend, change its domain, or broaden access to project secrets.
volcano_cli() {
    env -u VOLCANO_GITHUB_RELEASES_URL -u VOLCANO_CLI_RELEASES_URL volcano "$@"
}
volcano_cli use "$project" >/dev/null
volcano_cli cloud frontends get cobo >/dev/null
volcano_cli cloud frontends deploy --name cobo --path "$tmp/sitio" --framework nextjs \
    --variable-scope scoped --variable COBO_AUTH_ANON_KEY \
    --variable COBO_MERCHANT_AUTH_ANON_KEY --variable COBO_MERCHANT_APPLICATION_BASE_URL
echo 'Comprobando https://www.cobo.run/app…'
attempts=0
while [ "$attempts" -lt 36 ]; do
    if curl -fsSL --max-time 10 https://www.cobo.run/app -o "$tmp/app.html" &&
       grep -q 'CoBo · Caja móvil' "$tmp/app.html" &&
       curl -fsSL --max-time 10 https://www.cobo.run/app/manifest.webmanifest -o "$tmp/manifest" &&
       grep -q 'standalone' "$tmp/manifest" &&
       curl -fsSL --max-time 10 https://www.cobo.run/woocommerce/callback -o "$tmp/callback" &&
       grep -q 'WooCommerce' "$tmp/callback" &&
       bundle=$(grep -Eo 'app-[A-Za-z0-9_-]+\.js' "$tmp/app.html" | head -1) &&
       test -n "$bundle" &&
       curl -fsSL --max-time 10 "https://www.cobo.run/app/$bundle" -o "$tmp/app.js" &&
       grep -q 'woocommerce-connect' "$tmp/app.js" &&
       grep -q 'multiStore' "$tmp/app.js"; then
        echo 'Caja publicada en https://www.cobo.run/app'
        exit 0
    fi
    attempts=$((attempts + 1))
    sleep 5
done
echo 'La publicación sigue sin confirmarse. Revisa el estado antes de repetirla.' >&2
volcano_cli cloud frontends get cobo >/dev/null
exit 1
