#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")"
cargo test --offline
cargo build --release --offline
node_include="${NODE_INCLUDE:-${PREFIX:-/usr}/include/node}"
"${CC:-cc}" -O3 -shared -fPIC -I"$node_include" bridge.c target/release/libzhiyuan_text_scan_experiment.a -o scan.node -lm -ldl
