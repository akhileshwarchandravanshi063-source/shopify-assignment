#!/usr/bin/env bash
# One command to run the whole assignment live against the dev store:
#   - Part 2 product API on :3000 and Part 3 dashboard on :4000
#   - a Cloudflare quick tunnel for each (public HTTPS URLs Shopify can call)
#   - removes stale webhook subscriptions, then re-registers the Part 2
#     webhook and reconnects the store to Part 3 at the new tunnel URLs
# Needs: part2-product-api/.env and part3-audit-log/.env filled in, cloudflared,
# Node 22+. Press Ctrl+C to stop everything.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
P2="$ROOT/part2-product-api"
P3="$ROOT/part3-audit-log"
LOG="${TMPDIR:-/tmp}/shopify-demo-logs"
mkdir -p "$LOG"

# Node 22+ (node:sqlite). Use nvm if present.
if [ -s "$HOME/.nvm/nvm.sh" ]; then
  # shellcheck disable=SC1091
  . "$HOME/.nvm/nvm.sh"
  nvm use 26 >/dev/null 2>&1 || nvm use 22 >/dev/null 2>&1 || true
fi
node -e 'process.exit(+process.versions.node.split(".")[0] >= 22 ? 0 : 1)' \
  || { echo "Node 22 or newer is required (found $(node -v))."; exit 1; }
command -v cloudflared >/dev/null || { echo "cloudflared is missing: brew install cloudflared"; exit 1; }

envval() { grep -E "^$2=" "$1/.env" | head -1 | cut -d= -f2-; }
SHOP=$(envval "$P2" SHOPIFY_SHOP_DOMAIN)

cleanup() {
  echo
  echo "Stopping servers and tunnels..."
  kill $(jobs -p) 2>/dev/null || true
}
trap cleanup EXIT INT TERM

start_tunnel() { # <port> <name> -> prints the public URL
  cloudflared tunnel --no-autoupdate --url "http://localhost:$1" >"$LOG/tunnel-$2.log" 2>&1 &
  local url=""
  for _ in $(seq 60); do
    url=$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' "$LOG/tunnel-$2.log" | head -1 || true)
    [ -n "$url" ] && break
    sleep 1
  done
  [ -n "$url" ] || { echo "Tunnel for $2 did not start; see $LOG/tunnel-$2.log" >&2; return 1; }
  echo "$url"
}

wait_public() { # <url> <path>: wait until the tunnel answers from the internet
  local host=${1#https://} ip code=""
  for _ in $(seq 40); do
    ip=$(dig +short "$host" @1.1.1.1 | head -1)
    if [ -n "$ip" ]; then
      code=$(curl -s -m 6 -o /dev/null -w '%{http_code}' --resolve "$host:443:$ip" "$1$2" || true)
      [ "$code" = 200 ] && return 0
    fi
    sleep 2
  done
  echo "Tunnel $1 is not reachable yet (last status: ${code:-none})." >&2
  return 1
}

wait_local() { # <port> <path>
  for _ in $(seq 30); do
    curl -s -o /dev/null "http://localhost:$1$2" && return 0
    sleep 1
  done
  echo "Server on port $1 did not start; see $LOG" >&2
  return 1
}

echo "1/6  Starting tunnels..."
URL2=$(start_tunnel 3000 part2)
URL3=$(start_tunnel 4000 part3)

echo "2/6  Removing old webhook subscriptions (they point at expired tunnels)..."
(cd "$P2" && node --input-type=module -e '
  process.loadEnvFile(".env");
  const { createTokenProvider } = await import(process.cwd() + "/src/shopify/auth.js");
  const e = process.env;
  const tp = createTokenProvider({ shopDomain: e.SHOPIFY_SHOP_DOMAIN, clientId: e.SHOPIFY_CLIENT_ID, clientSecret: e.SHOPIFY_CLIENT_SECRET, accessToken: e.SHOPIFY_ADMIN_ACCESS_TOKEN || undefined });
  const gql = async (query) => {
    const r = await fetch(`https://${e.SHOPIFY_SHOP_DOMAIN}/admin/api/${e.SHOPIFY_API_VERSION || "2026-10"}/graphql.json`, {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": await tp.getToken() }, body: JSON.stringify({ query }) });
    return (await r.json()).data;
  };
  const subs = (await gql("{ webhookSubscriptions(first: 100) { nodes { id } } }")).webhookSubscriptions.nodes;
  for (const s of subs) await gql(`mutation { webhookSubscriptionDelete(id: "${s.id}") { deletedWebhookSubscriptionId } }`);
  console.log(`     removed ${subs.length}`);
')

echo "3/6  Starting Part 2 API (:3000) and Part 3 dashboard (:4000)..."
sed -i '' "s|^PUBLIC_BASE_URL=.*|PUBLIC_BASE_URL=$URL3|" "$P3/.env"
(cd "$P2" && npm start >"$LOG/part2.log" 2>&1) &
(cd "$P3" && npm start >"$LOG/part3.log" 2>&1) &
wait_local 3000 /health
wait_local 4000 /health

echo "4/6  Waiting for the tunnels to be reachable from the internet..."
wait_public "$URL2" /health
wait_public "$URL3" /health

echo "5/6  Registering the Part 2 products/update webhook..."
(cd "$P2" && npm run --silent webhook:register -- --url "$URL2/api/webhooks/products-update" >/dev/null) \
  && echo "     ok"

echo "6/6  Connecting $SHOP to the Part 3 audit log..."
BODY=$(printf '{"shop_domain":"%s","auth":{"mode":"client_credentials","client_id":"%s","client_secret":"%s"}}' \
  "$SHOP" "$(envval "$P2" SHOPIFY_CLIENT_ID)" "$(envval "$P2" SHOPIFY_CLIENT_SECRET)")
RESULT=$(curl -s -X POST http://localhost:4000/api/stores/connect \
  -H "authorization: Bearer $(envval "$P3" BOOTSTRAP_ADMIN_API_KEY)" \
  -H "content-type: application/json" -d "$BODY")
OK=$(echo "$RESULT" | grep -o '"ok":true' | wc -l | tr -d ' ')
echo "$RESULT" | grep -q '"verified":true' && echo "     verified, $OK webhook topics ok" || { echo "     connect failed: $RESULT" | head -c 400; echo; }

cat <<EOF

=====================================================================
 Everything is running.
   Part 3 dashboard : http://localhost:4000
                      sign in with BOOTSTRAP_ADMIN_API_KEY from part3-audit-log/.env
   Part 2 API       : http://localhost:3000   (try: curl localhost:3000/api/products?limit=3)
   Storefront       : https://$SHOP   (Part 1 sections on the home page)
   Logs             : $LOG
 Press Ctrl+C to stop.
=====================================================================
EOF
wait
