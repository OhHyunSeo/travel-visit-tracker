#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
export CI=1 EXPO_NO_TELEMETRY=1 EXPO_OFFLINE=1

npm --prefix travel_visit_tracker run check
node --test qa/map-transport/fixture/*.test.mjs
python3 -m unittest discover -s qa/map-transport/android -p 'test_*.py'
python3 -m unittest discover -s qa/map-transport/ios -p 'test_http_exchange.py'
python3 -m unittest discover -s qa/map-transport/ios -p 'test_tls_exchange.py'
python3 -m unittest discover -s qa/map-transport/ios -p 'test_tls_transport.py'
python3 -m unittest discover -s qa/map-transport/ios -p 'test_private_tls.py'
python3 -m unittest discover -s qa/map-transport/ios -p 'test_ledger_admission.py'
python3 -B -m unittest discover -s qa/map-transport/ios -p 'test_map_request_scope.py'
python3 -B -m unittest discover -s qa/map-transport/ios -p 'test_map_request_budget_transport.py'
python3 -B -m unittest discover -s qa/map-transport/ios -p 'test_map_http_response.py'
python3 -B -m unittest discover -s qa/map-transport/ios -p 'test_map_native_http_exchange.py'
python3 -B -m unittest discover -s qa/map-transport/ios -p 'test_map_native_request_queue.py'
python3 -m unittest discover -s qa/map-transport/ios-maplibre -p 'test_cancel_result.py'
python3 -m unittest discover -s qa/map-transport/ios-maplibre -p 'test_tls_result.py'
python3 -m unittest discover -s qa/map-transport/ios-maplibre -p 'test_tls_queue_result.py'
python3 -m unittest discover -s qa/map-transport/ios-maplibre -p 'test_fixture_action.py'
python3 -m unittest discover -s qa/map-transport/ios-maplibre -p 'test_action_delivery.py'
python3 -m unittest discover -s qa/map-transport/ios-maplibre -p 'test_tls_cancel*.py'
python3 -m unittest discover -s qa/map-transport/ios-maplibre -p 'test_tls_mixed_result.py'
python3 -m unittest discover -s qa/map-transport/ios-maplibre -p 'test_tls_policy_capture.py'
python3 -B -m unittest discover -s qa/map-transport/ios-rn -p 'test_*.py'
node --check backend/server.js
npm --prefix backend test
(
  cd travel_visit_tracker
  node --import tsx ../scripts/check-visit-sync.mts
  node --import tsx ../scripts/check-auth-deadline.mts
  node --import tsx ../scripts/check-photo-sync.mts
)
(
  cd backend
  node -e "for (const name of ['sharp', 'bcrypt', 'sqlite3']) require(name); console.log('Backend native dependencies loaded');"
)
(
  cd travel_visit_tracker
  # Local checks can leave an earlier export untouched by selecting a fresh directory.
  output_dir=dist
  if [[ -n "${VERIFY_EXPORT_DIR:-}" ]]; then
    output_dir="$VERIFY_EXPORT_DIR"
    if [[ -e "$output_dir" || -L "$output_dir" ]]; then
      echo "VERIFY_EXPORT_DIR must name a new directory." >&2
      exit 1
    fi
  fi
  npx --no-install expo export --platform android --platform ios --output-dir "$output_dir"
  node ../scripts/check-release-bundles.mjs "$output_dir"
)
