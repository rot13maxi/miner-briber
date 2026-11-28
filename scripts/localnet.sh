#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

LEDGER_DIR="${LEDGER_DIR:-$ROOT_DIR/.localnet/ledger}"
RPC_URL="${RPC_URL:-http://127.0.0.1:8899}"
WALLET="${ANCHOR_WALLET:-$HOME/.config/solana/id.json}"
VALIDATOR_LOG="$ROOT_DIR/.localnet/validator.log"
VALIDATOR_PID_FILE="$ROOT_DIR/.localnet/validator.pid"
usage() {
  cat <<'EOF'
Usage: scripts/localnet.sh <command>

Commands:
  up          Build program, start solana-test-validator, deploy, bootstrap state
  test        Start fresh validator, deploy with upgrade authority, run Anchor test suite, stop
  demo        Mine & claim two synthetic regtest blocks (P2WPKH h=1, P2TR h=128) and print status
  status      Print current on-chain config/campaign/vault status
  down        Stop the background solana-test-validator
  reset       Stop validator and remove .localnet/ ledger and state
EOF
}

stop_validator() {
  if [[ -f "$VALIDATOR_PID_FILE" ]]; then
    local pid
    pid="$(cat "$VALIDATOR_PID_FILE")"
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" || true
      for _ in $(seq 1 20); do
        kill -0 "$pid" 2>/dev/null || break
        sleep 0.25
      done
    fi
    rm -f "$VALIDATOR_PID_FILE"
  fi
}

wait_for_rpc() {
  for _ in $(seq 1 60); do
    if curl -sf "$RPC_URL" -X POST -H "Content-Type: application/json" \
      -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' | grep -q '"ok"'; then
      return 0
    fi
    sleep 0.5
  done
  echo "Validator did not become healthy at $RPC_URL. Check $VALIDATOR_LOG" >&2
  return 1
}

cmd_up() {
  mkdir -p "$ROOT_DIR/.localnet"
  stop_validator

  echo "==> Building Anchor program..."
  anchor build

  echo "==> Starting solana-test-validator (ledger: $LEDGER_DIR)..."
  rm -rf "$LEDGER_DIR"
  solana-test-validator \
    --ledger "$LEDGER_DIR" \
    --reset \
    --quiet \
    >"$VALIDATOR_LOG" 2>&1 &
  echo $! >"$VALIDATOR_PID_FILE"

  wait_for_rpc
  echo "==> Validator healthy at $RPC_URL (pid $(cat "$VALIDATOR_PID_FILE"))"

  echo "==> Airdropping SOL to $WALLET..."
  solana airdrop 10 --url "$RPC_URL" --keypair "$WALLET" >/dev/null

  echo "==> Deploying miner_briber..."
  anchor deploy --provider.cluster localnet --provider.wallet "$WALLET"

  echo "==> Bootstrapping config, difficulty table, mint, and campaign..."
  npx ts-node --transpile-only scripts/localnet.ts bootstrap --rpc "$RPC_URL" --wallet "$WALLET"
}

cmd_demo() {
  npx ts-node --transpile-only scripts/localnet.ts mine-claim --height 1 --script p2wpkh
  npx ts-node --transpile-only scripts/localnet.ts mine-claim --height 128 --script p2tr
  npx ts-node --transpile-only scripts/localnet.ts status
}
cmd_test() {
  mkdir -p "$ROOT_DIR/.localnet"
  stop_validator
  trap stop_validator EXIT

  echo "==> Building Anchor program..."
  anchor build

  echo "==> Starting solana-test-validator (ledger: $LEDGER_DIR)..."
  rm -rf "$LEDGER_DIR"
  solana-test-validator \
    --ledger "$LEDGER_DIR" \
    --reset \
    --quiet \
    >"$VALIDATOR_LOG" 2>&1 &
  echo $! >"$VALIDATOR_PID_FILE"

  wait_for_rpc
  solana airdrop 10 --url "$RPC_URL" --keypair "$WALLET" >/dev/null
  anchor deploy --provider.cluster localnet --provider.wallet "$WALLET"

  anchor test --skip-local-validator --skip-deploy --skip-build
}


case "${1:-}" in
  up)
    cmd_up
    ;;
  test)
    cmd_test
    ;;
  demo)
    cmd_demo
    ;;
  status)
    npx ts-node --transpile-only scripts/localnet.ts status
    ;;
  down)
    stop_validator
    echo "Stopped localnet validator."
    ;;
  reset)
    stop_validator
    rm -rf "$ROOT_DIR/.localnet"
    echo "Reset .localnet/."
    ;;
  *)
    usage
    exit 1
    ;;
esac
